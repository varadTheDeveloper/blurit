import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, sign } from 'node:crypto';
import {
  mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { generateKey, identity } from './protocol.js';
import { newGatewayKey, openGateway } from './gateway.js';
import { openCardPayload, openFromCards } from './open-network.js';
import { createNetworkClient } from './network-client.js';
import { createSecret, makeReceipt } from './author-client.js';

const arg = process.argv[2] ?? '16';
if (process.argv.length > 3 || !/^(?:[3-9]|1[0-6])$/.test(arg)) {
  console.error('Usage: node fleet.js [3-16]');
  process.exit(2);
}

const count = Number(arg);
const started = performance.now();
const elapsed = () => Math.round(performance.now() - started);
const COOLDOWN = 15_250;
const SYNC_WAIT = 17_000;
const TIMEOUT = 180_000;
const host = '127.0.0.1';
const local = port => `http://${host}:${port}`;
const secret = () => randomBytes(32).toString('hex');
const network = `blurit-fleet-${randomBytes(8).toString('hex')}`;
const script = name => fileURLToPath(new URL(name, import.meta.url));
const save = (path, data) =>
  writeFileSync(path, data, { flag: 'wx', mode: 0o600 });

const sites = [];
const children = new Set();
const reservations = new Set();
const controller = new AbortController();
const { signal } = controller;
const wait = ms => sleep(ms, undefined, { signal });
const metrics = {
  ok: false,
  mode: 'open',
  nodes: count,
  entries: count,
  sqliteDatabases: 0,
  published: 0,
  replicated: 0,
  deleted: 0,
  offline: 0,
  survivingReplicas: 0,
  ohttpRequests: 0,
  timingsMs: {}
};

const baseEnv = {};
for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'TMPDIR']) {
  if (process.env[key]) baseEnv[key] = process.env[key];
}

let root, trustFile, directoryFile, failure, closing;
let phase = 'setup';

function fail(error) {
  if (failure) return;
  failure = error instanceof Error ? error : new Error(String(error));
  metrics.failedPhase = phase;
  controller.abort(failure);
}

function cleanup() {
  if (!root) return;
  rmSync(root, {
    recursive: true, force: true, maxRetries: 8, retryDelay: 100
  });
  root = undefined;
}

process.on('exit', () => {
  for (const child of children) {
    try { child.kill('SIGKILL'); } catch {}
  }
  try { cleanup(); } catch {}
});

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => fail(new Error(`Interrupted by ${sig}`)));
}
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

const deadline = setTimeout(() => fail(new Error('Fleet deadline exceeded')), TIMEOUT);

function reserve() {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const server = createServer(socket => socket.destroy());
    reservations.add(server);
    server.once('error', reject);
    server.listen({ host, port: 0, exclusive: true }, () => {
      resolve({ server, port: server.address().port });
    });
  });
}

async function release({ server }) {
  if (!reservations.delete(server)) return;
  await new Promise(resolve => server.close(resolve));
}

function launch(site, name, cwd, env) {
  signal.throwIfAborted();
  const child = spawn(process.execPath, [script(name)], {
    cwd,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...baseEnv,
      TRUST_FILE: trustFile,
      DIRECTORY_FILE: directoryFile,
      ENTRY_TOKEN: site.token,
      ...env
    }
  });
  children.add(child);
  site.children.push(child);
  let diagnostic = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    diagnostic = (diagnostic + chunk).slice(-1500);
  });
  child.on('error', error => {
    if (!child.expected && !closing) fail(error);
  });
  child.done = new Promise(resolve => {
    child.once('close', (code, sig) => {
      children.delete(child);
      resolve();
      if (!child.expected && !closing) {
        fail(new Error(
          `${site.name} ${name} exited (${sig ?? code}): ${diagnostic.trim()}`
        ));
      }
    });
  });
}

async function stop(group) {
  const active = group.filter(child => children.has(child));
  for (const child of active) child.expected = true;
  await Promise.all(active.map(async child => {
    const force = setTimeout(() => {
      if (children.has(child)) child.kill('SIGKILL');
    }, 2500);
    try {
      child.kill('SIGTERM');
      await child.done;
    } finally {
      clearTimeout(force);
    }
  }));
}

async function shutdown() {
  closing = true;
  clearTimeout(deadline);
  if (!signal.aborted) controller.abort();
  const hardStop = setTimeout(() => {
    for (const child of children) {
      try { child.kill('SIGKILL'); } catch {}
    }
    fail(new Error('Process cleanup timed out'));
    finish();
    process.exit(1);
  }, 10_000);
  try {
    await Promise.all([
      stop([...children]),
      ...Array.from(reservations, server => release({ server }))
    ]);
    cleanup();
  } catch (error) {
    fail(error);
  } finally {
    clearTimeout(hardStop);
  }
}

async function ready(url) {
  const until = performance.now() + 25_000;
  while (performance.now() < until) {
    signal.throwIfAborted();
    try {
      const response = await fetch(url, {
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(1500)])
      });
      await response.body?.cancel();
      if (response.ok) return;
    } catch {
      signal.throwIfAborted();
    }
    await wait(200);
  }
  throw new Error(`Readiness timeout for ${url}`);
}

async function prepare(index) {
  const name = `node-${index + 1}`;
  const dir = join(root, name);
  const entryDir = join(root, `${name}-entry`);
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(entryDir, { mode: 0o700 });

  const [publisher, entry, pem, keys] = await Promise.all([
    reserve(), reserve(), generateKey(), newGatewayKey()
  ]);
  const gateway = await openGateway(keys);
  const config = Buffer.from(await gateway.publicKeyConfig).toString('base64');
  signal.throwIfAborted();

  save(join(dir, 'relay.pem'), pem);
  save(join(dir, 'gateway.private.json'), JSON.stringify(keys));

  const node = {
    origin: identity(pem).origin,
    url: local(publisher.port),
    entry: local(entry.port),
    config
  };
  const card = { v: 3, network, ...node };
  card.sig = sign(null, openCardPayload(card), pem).toString('base64url');

  return {
    name, dir, entryDir, publisher, entry, node, card,
    sqlite: join(dir, 'relay.sqlite'),
    admin: secret(), token: secret(), children: [], nextRequest: 0
  };
}

async function start(site) {
  await release(site.publisher);
  launch(site, 'server.js', site.dir, {
    PORT: String(site.publisher.port),
    SQLITE_FILE: site.sqlite,
    ADMIN_KEY: site.admin
  });
  await ready(`${site.node.url}/relay/v2/directory`);
  assert.ok(statSync(site.sqlite).size > 0, `${site.name}: empty SQLite file`);
  metrics.sqliteDatabases++;

  await release(site.entry);
  launch(site, 'entry-server.js', site.entryDir, {
    ENTRY_PORT: String(site.entry.port),
    PUBLISHER_URL: site.node.url,
    PUBLIC_CONFIG: site.node.config
  });
  await ready(`${site.node.entry}/`);
}

async function setup() {
  root = mkdtempSync(join(tmpdir(), 'blurit-fleet-'));
  trustFile = join(root, 'trust.json');
  directoryFile = join(root, 'directory.json');
  sites.push(...await Promise.all(
    Array.from({ length: count }, (_, i) => prepare(i))
  ));
  signal.throwIfAborted();

  const { trust, directory } = await openFromCards(sites.map(s => s.card));
  assert.equal(trust.mode, 'open');
  assert.equal(directory.nodes.length, count);
  save(trustFile, JSON.stringify(trust));
  save(directoryFile, JSON.stringify(directory));

  await Promise.all(sites.map(async site => {
    site.client = await createNetworkClient({
      directory, trust,
      preferred: site.node.entry,
      requireRead: false,
      allowSwitch: () => false,
      onChange: ({ entry }) => assert.equal(entry, site.node.entry)
    });
  }));

  phase = 'startup';
  await Promise.all(sites.map(start));
  assert.equal(children.size, count * 2);
  assert.equal(metrics.sqliteDatabases, count);
  metrics.timingsMs.ready = elapsed();
}

async function request(site, operation) {
  while (site.nextRequest > performance.now()) {
    await wait(Math.ceil(site.nextRequest - performance.now()));
  }
  signal.throwIfAborted();
  metrics.ohttpRequests++;
  try {
    return await operation(site.client);
  } finally {
    site.nextRequest = performance.now() + COOLDOWN;
  }
}

async function publish(site) {
  const text = `Blurit fleet ${randomBytes(16).toString('hex')}`;
  const { secret, deleteHash } = await createSecret();
  const result = await request(site, client =>
    client({ action: 'post', text, deleteHash })
  );
  assert.equal(result.ok, true);
  assert.equal(result.version, 1);
  assert.equal(result.origin, site.node.origin);
  assert.equal(result.network, network);
  const receipt = makeReceipt(result, secret);
  metrics.published++;
  return { text, receipt };
}

async function readAll(group, expected, absent, metric) {
  await Promise.all(group.map(async site => {
    const page = await request(site, client =>
      client({ action: 'read', offset: 0 })
    );
    assert.equal(page.version, 1);
    assert.equal(page.more, false, `${site.name}: unexpected extra page`);
    if (expected) {
      const post = page.posts.find(p => p.id === expected.receipt.id);
      assert.ok(post, `${site.name}: missing replicated post`);
      assert.equal(post.origin, expected.receipt.origin);
      assert.equal(post.text, expected.text);
    }
    if (absent) {
      assert.ok(!page.posts.some(p =>
        p.id === absent.receipt.id || p.text === absent.text
      ), `${site.name}: deleted post still visible`);
    }
    assert.equal(page.posts.length, expected ? 1 : 0,
      `${site.name}: unexpected board contents`);
    metrics[metric]++;
  }));
  assert.equal(metrics[metric], group.length);
}

async function run() {
  await setup();
  const [first, second] = sites;

  phase = 'publish';
  const original = await publish(first);
  metrics.timingsMs.firstPublished = elapsed();

  phase = 'replication';
  await wait(SYNC_WAIT);
  await readAll(sites, original, null, 'replicated');
  metrics.timingsMs.allReplicated = elapsed();

  phase = 'receipt deletion';
  const ack = await request(first, client =>
    client.deletePost(original.receipt, route =>
      route.entry === first.node.entry &&
      route.origin === original.receipt.origin &&
      route.id === original.receipt.id
    )
  );
  assert.equal(ack.ok, true);
  assert.equal(ack.version, 1);
  metrics.timingsMs.deleteAccepted = elapsed();

  phase = 'deletion propagation';
  await wait(SYNC_WAIT);
  await readAll(sites, null, original, 'deleted');
  metrics.timingsMs.allDeleted = elapsed();

  phase = 'offline';
  await stop(first.children);
  assert.ok(first.children.every(child => !children.has(child)));
  assert.equal(children.size, (count - 1) * 2);
  metrics.offline = 1;
  metrics.timingsMs.firstOffline = elapsed();

  phase = 'surviving publisher';
  const replacement = await publish(second);
  assert.notEqual(replacement.receipt.id, original.receipt.id);
  assert.notEqual(replacement.receipt.origin, original.receipt.origin);
  metrics.timingsMs.secondPublished = elapsed();

  phase = 'surviving replication';
  await wait(SYNC_WAIT);
  await readAll(sites.slice(1), replacement, original, 'survivingReplicas');
  assert.equal(children.size, (count - 1) * 2);
  metrics.timingsMs.survivorsVerified = elapsed();
  phase = 'cleanup';
}

function finish() {
  metrics.ok = !failure;
  metrics.timingsMs.total = elapsed();
  if (failure) {
    metrics.error = failure.message;
    process.exitCode = 1;
  }
  console.log(JSON.stringify(metrics));
}

try {
  await Promise.race([
    run(),
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    })
  ]);
} catch (error) {
  fail(error);
} finally {
  await shutdown();
  finish();
}
