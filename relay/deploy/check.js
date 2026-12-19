import {accessSync, constants, lstatSync, readFileSync, realpathSync} from 'node:fs';
import {dirname, isAbsolute, normalize} from 'node:path';

let stage = 'arguments';

function requireValid(condition) {
  if (!condition) throw Error();
}

function check(label, condition) {
  stage = label;
  requireValid(condition);
}

function absolute(path) {
  return typeof path === 'string' && isAbsolute(path) &&
    normalize(path) === path && !/[\s\x00-\x1f\x7f]/.test(path);
}

function file(path, limit, secret = false) {
  requireValid(absolute(path) && realpathSync(path) === path);
  const stat = lstatSync(path);
  requireValid(stat.isFile() && stat.size > 0 && stat.size <= limit);
  requireValid((stat.mode & 0o022) === 0);
  if (secret) {
    requireValid((stat.mode & 0o037) === 0);
    requireValid(stat.uid === 0 || stat.uid === process.getuid());
    if (stat.mode & 0o040) requireValid(stat.gid === process.getgid());
  }
  return readFileSync(path, 'utf8');
}

function readEnv(path, allowed) {
  stage = 'environment file permissions or contents';
  const source = file(path, 65536, true);
  requireValid(!source.includes('\0') && !source.includes('\uFFFD'));
  const result = Object.create(null);
  for (const line of source.split(/\r?\n/)) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const match = /^([A-Z][A-Z0-9_]*)=([!-~]+)$/.exec(line);
    requireValid(match && allowed.has(match[1]));
    const [, key, value] = match;
    requireValid(!Object.hasOwn(result, key));
    requireValid(!/['"\\`$#]/.test(value) && !/REPLACE/i.test(value));
    result[key] = value;
  }
  return result;
}

function origin(value) {
  requireValid(typeof value === 'string');
  const url = new URL(value);
  requireValid(url.protocol === 'https:' && url.origin === value);
  requireValid(!url.username && !url.password && url.port !== '0');
  const host = url.hostname;
  requireValid(!host.endsWith('.') && !host.includes('*'));
  requireValid(!/^(?:.*\.)?(?:localhost|onion)$/.test(host));
  requireValid(host.startsWith('[') || (host.length <= 253 &&
    host.split('.').every(label =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))));
  return value;
}

function origins(values) {
  requireValid(Array.isArray(values) && values.length > 0);
  values.forEach(origin);
  requireValid(new Set(values).size === values.length);
}

function writableParent(path) {
  requireValid(absolute(path));
  const parent = dirname(path);
  requireValid(realpathSync(parent) === parent);
  const stat = lstatSync(parent);
  requireValid(stat.isDirectory() && (stat.mode & 0o077) === 0);
  requireValid(stat.uid === process.getuid());
  accessSync(parent, constants.W_OK | constants.X_OK);
}

function secret(value) {
  return /^[a-f0-9]{64}$/.test(value ?? '') && !/^(.)\1+$/.test(value);
}

async function main() {
  const [role, path, flag, ...extra] = process.argv.slice(2);
  requireValid(['entry', 'publisher'].includes(role) && absolute(path));
  requireValid(!extra.length && (flag === undefined || flag === '--service'));
  check('Node.js 26 on Linux', process.platform === 'linux' &&
    process.versions.node.split('.')[0] === '26');
  check('non-root service identity', process.getuid() !== 0);

  const common = ['TRUST_FILE', 'DIRECTORY_FILE', 'SEEDS_FILE', 'ENTRY_TOKEN'];
  const entry = ['ENTRY_PORT', 'LOCAL_PROXY', 'PUBLISHER_URL', 'PUBLIC_CONFIG', 'FRONTEND_ORIGINS', 'LOCAL_GATEWAY', 'LINK_READS'];
  const publisher = ['PORT', 'ADMIN_KEY', 'RELAY_KEY', 'GATEWAY_KEY', 'SQLITE_FILE', 'DATABASE_URL','LINK_ACCEPT','LINK_SEED','LINK_BLOCK'];
  const allowed = new Set([...common, ...(role === 'entry' ? entry : publisher)]);
  const env = readEnv(path, allowed);
  const managed = [...common, ...entry, ...publisher, 'PEERS_FILE', 'ONION_ONLY'];

  if (flag === '--service') {
    check('service environment file identity', path === `/etc/blurit/${role}.env`);
    check('service production environment', process.env.NODE_ENV === 'production');
    for (const key of managed) {
      check('service environment differs from file', process.env[key] === env[key]);
    }
  }

  // Application imports must see only the selected deployment configuration.
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env, {NODE_ENV: 'production'});

  const config = `/etc/blurit/${role}`;
  const state = `/var/lib/blurit-${role}`;
  check('ENTRY_TOKEN', secret(env.ENTRY_TOKEN));
  check('TRUST_FILE location', env.TRUST_FILE === `${config}/trust.json`);
  check('DIRECTORY_FILE location', env.DIRECTORY_FILE === `${state}/directory.json`);

  stage = 'trust file';
  const trust = JSON.parse(file(env.TRUST_FILE, 1024 * 1024));
  requireValid(trust && typeof trust === 'object' && !Array.isArray(trust));
  const open = trust.mode === 'open';
  for (const key of ['LOCAL_GATEWAY','LINK_ACCEPT','LINK_READS'])
    if (env[key] !== undefined) check(key, open && env[key]==='1');
  if(env.LINK_SEED) {
    check('LINK_SEED', open && /^https:\/\/[a-z0-9.-]+$/.test(env.LINK_SEED));
    origin(env.LINK_SEED);
  }
  if(env.LINK_BLOCK) check('LINK_BLOCK',open && /^[a-zA-Z0-9.,_-]+$/.test(env.LINK_BLOCK));

  let seeds;
  if (open) {
    check('open mode requires SEEDS_FILE to be unset', env.SEEDS_FILE === undefined);
  } else {
    check('SEEDS_FILE location', env.SEEDS_FILE === `${config}/seeds.json`);
    stage = 'publisher discovery seeds';
    const {parseSeeds} = await import('../dns-seeds.js');
    seeds = parseSeeds(JSON.parse(file(env.SEEDS_FILE, 1024 * 1024)));
    seeds.urls.forEach(origin);
  }

  stage = 'directory cache permissions';
  writableParent(env.DIRECTORY_FILE);
  file(env.DIRECTORY_FILE, 4 * 1024 * 1024, true);
  if (!open) accessSync(env.DIRECTORY_FILE, constants.W_OK);

  stage = open ? 'open directory verification' : 'signed directory verification';
  const {loadMesh} = await import('../mesh.js');
  const mesh = await loadMesh();
  requireValid(mesh && (mesh.trust.mode === 'open') === open);
  requireValid(mesh.doc?.expires > Date.now() && Array.isArray(mesh.doc.nodes));
  requireValid(!open || mesh.doc.v === 3);
  const nodes = mesh.doc.nodes;
  requireValid(nodes.length > 0);
  for (const node of nodes) {
    origin(node.url);
    origin(node.entry);
  }

  if (!open) {
    const publishers = new Set(nodes.map(node => node.url));
    check('publisher seed membership', seeds.urls.every(url => publishers.has(url)));
  }

  if (role === 'entry') {
    check('ENTRY_PORT', env.ENTRY_PORT === '8790');
    check('LOCAL_PROXY', env.LOCAL_PROXY === '1');
    stage = 'FRONTEND_ORIGINS';
    const allowedSites = env.FRONTEND_ORIGINS.split(',');
    requireValid(allowedSites.length===new Set(allowedSites).size);
    for(const site of allowedSites) {
      if(site!=='http://127.0.0.1:18888') origin(site);
    }
    stage = 'PUBLISHER_URL';
    origin(env.PUBLISHER_URL);
    stage = 'PUBLIC_CONFIG';
    const bytes = Buffer.from(env.PUBLIC_CONFIG, 'base64');
    requireValid(bytes.length === 76 && bytes.toString('base64') === env.PUBLIC_CONFIG);
    check('paired publisher directory membership',
      nodes.some(node => node.url === env.PUBLISHER_URL && node.config === env.PUBLIC_CONFIG));
  } else {
    check('PORT', env.PORT === '8787');
    check('ADMIN_KEY', secret(env.ADMIN_KEY) && env.ADMIN_KEY !== env.ENTRY_TOKEN);
    check('RELAY_KEY location', env.RELAY_KEY === `${config}/relay.pem`);
    check('GATEWAY_KEY location', env.GATEWAY_KEY === `${config}/gateway.private.json`);

    stage = 'publisher signing key';
    const {identity} = await import('../protocol.js');
    const signer = identity(file(env.RELAY_KEY, 65536, true));
    stage = 'publisher gateway key';
    const {openGateway} = await import('../gateway.js');
    const gateway = await openGateway(JSON.parse(file(env.GATEWAY_KEY, 65536, true)));
    const publicConfig = Buffer.from(await gateway.publicKeyConfig).toString('base64');
    check('publisher key directory membership',
      nodes.some(node => node.origin === signer.origin && node.config === publicConfig));

    check('exactly one database setting', Boolean(env.SQLITE_FILE) !== Boolean(env.DATABASE_URL));
    if (env.SQLITE_FILE) {
      check('SQLITE_FILE location', env.SQLITE_FILE === `${state}/board.sqlite`);
      stage = 'SQLite permissions';
      writableParent(env.SQLITE_FILE);
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        const target = env.SQLITE_FILE + suffix;
        const stat = lstatSync(target, {throwIfNoEntry: false});
        if (!stat) continue;
        requireValid(stat.isFile() && stat.uid === process.getuid() &&
          (stat.mode & 0o077) === 0 && stat.nlink === 1);
        accessSync(target, constants.R_OK | constants.W_OK);
      }
    } else if (env.DATABASE_URL === 'postgresql:///blurit_board?host=/var/run/postgresql&user=blurit-publisher') {
      check('local PostgreSQL peer authentication',open);
    } else {
      stage = 'PostgreSQL URL or TLS policy';
      const db = new URL(env.DATABASE_URL);
      requireValid(['postgres:', 'postgresql:'].includes(db.protocol));
      requireValid(db.hostname && db.username && db.password && !db.hash);
      requireValid(/^\/[A-Za-z0-9_-]+$/.test(db.pathname));
      requireValid(db.searchParams.get('sslmode') === 'verify-full');
      requireValid([...db.searchParams].length === 1);
    }
  }

  if (!open && mesh.doc.expires - Date.now() < 86400000) {
    console.warn('Blurit warning: signed directory expires within 24 hours.');
  }
  console.log(`Blurit ${role} ${open ? 'open' : 'signed'} offline checks passed.`);
}

try {
  await main();
} catch {
  console.error(`Blurit configuration rejected: ${stage}.`);
  process.exitCode = 1;
}
