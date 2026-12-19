import {
  chmodSync, chownSync, closeSync, fchmodSync, fchownSync, lstatSync,
  mkdirSync, openSync, readFileSync, readdirSync, realpathSync,
  renameSync, writeFileSync
} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {isIP} from 'node:net';

const app = '/opt/blurit';
const config = '/etc/blurit';
const systemd = '/etc/systemd/system';
const caddy = '/etc/caddy/Caddyfile';
const backup = `${caddy}.blurit-backup`;
const roles = ['entry', 'publisher'];

let stage = 'arguments';

function requireValid(condition) {
  if (!condition) throw Error();
}

function absent(path) {
  requireValid(!lstatSync(path, {throwIfNoEntry: false}));
}

function hostname(host) {
  return host.length <= 253 && host.includes('.') && !isIP(host) &&
    !/(?:^|\.)(?:localhost|onion)$/.test(host) &&
    host.split('.').every(label =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function origin(value) {
  const url = new URL(value);
  requireValid(url.protocol === 'https:' && url.origin === value &&
    url.port !== '0' && (hostname(url.hostname) ||
      isIP(url.hostname.replace(/^\[|\]$/g, ''))) &&
    !/REPLACE/i.test(value));
}

function directory(path, mode, gid = 0) {
  mkdirSync(path, {mode: 0o700});
  chownSync(path, 0, gid);
  chmodSync(path, mode);
}

function write(path, contents, mode, gid = 0, uid = 0) {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, contents);
    fchownSync(fd, uid, gid);
    fchmodSync(fd, mode);
  } finally {
    closeSync(fd);
  }
}

function run(args, env = {}) {
  execFileSync(process.execPath, args, {cwd: app, env, stdio: 'ignore'});
}

function renderCaddy(domain) {
  const source = readFileSync(`${app}/deploy/Caddyfile`, 'utf8').replaceAll('\r\n', '\n');
  requireValid(source.includes('entry-a.example {') &&
    source.includes('publisher-a.example {') &&
    source.includes('@gateway {') && source.includes('handle @gateway {'));

  const result = source
    .replace(/^entry-a\.example \{/m, `${domain} {`)
    .replace(/^publisher-a\.example \{/m, `publisher.${domain} {`)
    .replace(/^[ \t]*# Replace these addresses[^\n]*\n/m, '')
    .replace(/^([ \t]+)@gateway \{\r?\n[\s\S]*?^\1\}\r?\n/m, '')
    .replace(/^([ \t]+)handle @gateway \{\r?\n[\s\S]*?^\1\}\r?\n/m, '');

  requireValid(!result.includes('@gateway') && !result.includes('/gateway') &&
    !result.includes('192.0.2.10') && !result.includes('2001:db8::10'));
  return result;
}

function packagedCaddy() {
  const stat = lstatSync(caddy);
  requireValid(realpathSync(caddy) === caddy && stat.isFile() &&
    stat.uid === 0 && stat.nlink === 1 && !(stat.mode & 0o022));

  const files = execFileSync('/usr/bin/dpkg-query',
    ['-W', '-f=${Conffiles}', 'caddy'], {encoding: 'utf8'});
  const match = files.match(/^\s*\/etc\/caddy\/Caddyfile\s+([a-f0-9]{32})[ \t]*$/m);
  const contents = readFileSync(caddy);
  requireValid(match &&
    createHash('md5').update(contents).digest('hex') === match[1]);
  return contents;
}

function main() {
  process.umask(0o077);
  const [domain, database, seed = 'off', ...extra] =
    process.argv.slice(2);

  requireValid(process.platform === 'linux' && process.getuid() === 0 &&
    process.versions.node.startsWith('26.') && !extra.length &&
    domain && hostname(domain) && hostname(`publisher.${domain}`) &&
    ['sqlite', 'postgres'].includes(database));

  const entry = `https://${domain}`;
  const publisher = `https://publisher.${domain}`;
  origin(entry);
  origin(publisher);
  const joining = seed !== 'off' && seed !== 'accept';
  if (joining) origin(seed);

  stage = 'fresh installation and private directories';
  absent(config);
  absent(backup);
  absent(`${caddy}.blurit-new`);
  absent(`${systemd}/blurit@.service`);
  absent(`${systemd}/blurit@.service.d`);

  for (const path of [app, `${app}/deploy`, '/etc', '/etc/caddy', systemd, '/var/lib']) {
    const stat = lstatSync(path);
    requireValid(realpathSync(path) === path && stat.isDirectory() &&
      stat.uid === 0 && !(stat.mode & 0o022));
  }

  const accounts = {};
  for (const role of roles) {
    const account = `blurit-${role}`;
    const state = `/var/lib/${account}`;
    const uid = Number(execFileSync('/usr/bin/id', ['-u', account], {encoding: 'utf8'}));
    const gid = Number(execFileSync('/usr/bin/id', ['-g', account], {encoding: 'utf8'}));
    const stat = lstatSync(state);

    requireValid(uid > 0 && gid > 0 && realpathSync(state) === state &&
      stat.isDirectory() && stat.uid === uid && stat.gid === gid &&
      (stat.mode & 0o7777) === 0o700 && readdirSync(state).length === 0);

    absent(`${systemd}/blurit@${role}.service`);
    absent(`${systemd}/blurit@${role}.service.d`);
    accounts[role] = {uid, gid, state};
  }
  requireValid(accounts.entry.uid !== accounts.publisher.uid &&
    accounts.entry.gid !== accounts.publisher.gid);

  stage = 'packaged Caddyfile and deployment templates';
  const original = packagedCaddy();
  const rendered = renderCaddy(domain);
  const unit = readFileSync(`${app}/deploy/blurit@.service`, 'utf8');
  requireValid(/^Restart=on-failure\r?$/m.test(unit));

  stage = 'private configuration creation';
  directory(config, 0o755);
  for (const role of roles)
    directory(`${config}/${role}`, 0o750, accounts[role].gid);

  const keys = {
    RELAY_KEY: `${config}/publisher/relay.pem`,
    GATEWAY_KEY: `${config}/publisher/gateway.private.json`
  };

  stage = 'publisher key generation';
  run(['server.js', 'keygen'], {RELAY_KEY: keys.RELAY_KEY});
  run(['server.js', 'gateway-keygen'], {GATEWAY_KEY: keys.GATEWAY_KEY});
  for (const path of Object.values(keys)) {
    const stat = lstatSync(path);
    requireValid(stat.isFile() && stat.uid === 0 && stat.nlink === 1);
    chownSync(path, 0, accounts.publisher.gid);
    chmodSync(path, 0o640);
  }

  stage = 'signed publisher card and open network';
  const cardPath = `${config}/publisher/card.json`;
  const network = `${config}/publisher/open`;
  run(['open-operator.js', 'card', 'blurit', publisher, entry, cardPath], keys);
  run(['open-operator.js', 'follow', network, cardPath]);

  const card = JSON.parse(readFileSync(cardPath, 'utf8'));
  requireValid(card.v === 3 && card.network === 'blurit' &&
    card.url === publisher && card.entry === entry &&
    Buffer.from(card.config, 'base64').length === 76 &&
    Buffer.from(card.config, 'base64').toString('base64') === card.config);

  const trust = readFileSync(`${network}/trust.json`);
  const directoryData = readFileSync(`${network}/directory.json`);
  const token = randomBytes(32).toString('hex');
  const admin = randomBytes(32).toString('hex');
  requireValid(token !== admin);

  stage = 'role configuration';
  for (const role of roles) {
    const {uid, gid, state} = accounts[role];
    const trustPath = `${config}/${role}/trust.json`;
    const directoryPath = `${state}/directory.json`;
    write(trustPath, trust, 0o640, gid);
    write(directoryPath, directoryData, 0o600, gid, uid);

    const env = {
      ENTRY_TOKEN: token,
      TRUST_FILE: trustPath,
      DIRECTORY_FILE: directoryPath
    };

    if (role === 'entry') {
      Object.assign(env, {
        ENTRY_PORT: 8790,
        LOCAL_PROXY: 1,
        LOCAL_GATEWAY: 1,
        PUBLISHER_URL: publisher,
        PUBLIC_CONFIG: card.config,
        FRONTEND_ORIGINS: entry
      });
      if (seed !== 'off') env.LINK_READS = 1;
    } else {
      Object.assign(env, {PORT: 8787, ADMIN_KEY: admin, ...keys});
      if (database === 'sqlite') env.SQLITE_FILE = `${state}/board.sqlite`;
      else env.DATABASE_URL =
        'postgresql:///blurit_board?host=/var/run/postgresql&user=blurit-publisher';
      if (joining) env.LINK_SEED = seed;
      if (seed !== 'off') env.LINK_ACCEPT = 1;
    }

    const contents = Object.entries(env).map(([key, value]) =>
      `${key}=${value}\n`).join('');
    write(`${config}/${role}.env`, contents, 0o640, gid);
  }

  stage = 'systemd service installation';
  write(`${systemd}/blurit@.service`, unit, 0o644);
  for (const role of roles) {
    const path = `${systemd}/blurit@${role}.service.d`;
    const script = role === 'entry' ? 'entry-server.js' : 'server.js';
    directory(path, 0o755);
    write(`${path}/open.conf`,
      `[Service]\nExecStart=\nExecStart=/usr/bin/node ${app}/${script}\n`, 0o644);
  }

  stage = 'Caddyfile backup and installation';
  write(`${caddy}.blurit-new`, rendered, 0o644);
  requireValid(packagedCaddy().equals(original));
  write(backup, original, 0o644);
  renameSync(`${caddy}.blurit-new`, caddy);
}

try {
  main();
} catch {
  console.error(`Blurit configuration stopped during ${stage}.`);
  if (stage === 'arguments')
    console.error('Usage: configure.mjs DOMAIN sqlite|postgres [off|accept|HTTPS_ORIGIN]');
  else
    console.error('Check the installation before retrying. Existing keys must be preserved.');
  process.exitCode = 1;
}
