import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { availableParallelism } from 'node:os';
import { parseArgs } from 'node:util';
import express from 'express';
import { generateKey, identity, TTL } from './protocol.js';
import { openStore } from './storage.js';
import { meshRoutes } from './mesh.js';
import { verifyProof } from './proof.js';
import { newGatewayKey, openGateway, gatewayRoute } from './gateway.js';
import { createEntry } from './entry.js';
import { exchange } from './client.js';

const limits = {
  origins: 16,
  events: 1000,
  reads: 128,
  concurrency: 16
};

const host = '127.0.0.1';
const round = n => Math.round(n * 1000) / 1000;
const elapsed = start => performance.now() - start;
const rate = (count, ms) => ms > 0 ? round(count * 1000 / ms) : null;

function settings() {
  const { values } = parseArgs({
    options: Object.fromEntries(Object.keys(limits).map(name => [name, { type: 'string' }])),
    strict: true,
    allowPositionals: false
  });
  const config = {};
  for (const [name, max] of Object.entries(limits)) {
    const raw = values[name] ?? process.env[`SCALE_${name.toUpperCase()}`] ?? String(max);
    if (!/^[1-9]\d*$/.test(raw) || Number(raw) > max) {
      throw Error(`--${name} must be an integer from 1 to ${max}`);
    }
    config[name] = Number(raw);
  }
  config.concurrency = Math.min(config.concurrency, config.reads);
  return config;
}

function memory() {
  const { rss, heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage();
  return { rss, heapUsed, heapTotal, external, arrayBuffers };
}

function phase(count, start) {
  const ms = elapsed(start);
  return { count, ms: round(ms), perSecond: rate(count, ms) };
}

async function listen(app, servers) {
  const server = app.listen(0, host);
  servers.push(server);
  await once(server, 'listening');
  const address = server.address();
  assert.equal(address.address, host);
  return `http://${host}:${address.port}`;
}

async function stop(server) {
  if (!server.listening) return;
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

async function checkPage(page, offset, expected, doc, approved, now) {
  const slice = expected.slice(offset, offset + 10);
  assert.equal(page.posts.length, slice.length);
  assert.equal(page.more, offset + 10 < expected.length);
  for (const [index, item] of page.posts.entries()) {
    const verified = await verifyProof(item, doc.network, approved, now);
    const original = slice[index];
    assert.equal(verified.id, original.id);
    assert.equal(verified.origin, original.origin);
    assert.equal(verified.text, original.text);
    assert.equal(item.event.sig, original.sig);
  }
  return slice.length;
}

async function loopback({ store, signer, federation, doc, approved, now, expected, config }) {
  const servers = [];
  const token = randomBytes(32).toString('hex');
  const keys = await newGatewayKey();
  const gateway = await openGateway(keys);
  const keyConfig = Buffer.from(await gateway.publicKeyConfig).toString('base64');
  const action = offset => ({
    action: 'read',
    offset,
    network: doc.network,
    version: doc.version
  });

  try {
    const app = express();
    app.disable('x-powered-by');
    app.use('/gateway', gatewayRoute({
      gateway, token, store, signer, now, directory: doc, federation
    }));
    const gatewayUrl = `${await listen(app, servers)}/gateway`;

    // Measure the installed encoder's ciphertext size using an isolated sink.
    // No plaintext is decoded and no gateway credentials are accepted here.
    let size;
    const probe = express();
    probe.post('/ohttp', express.raw({
      type: 'message/ohttp-req',
      limit: 8192,
      inflate: false
    }), (req, res) => {
      if (Buffer.isBuffer(req.body)) size = req.body.length;
      res.status(400).end();
    });
    const probeUrl = `${await listen(probe, servers)}/ohttp`;
    try {
      await exchange(action(0), keyConfig, probeUrl, now());
    } catch (error) {
      if (!size) throw error;
    }
    await stop(servers.pop());
    assert.ok(Number.isSafeInteger(size) && size > 4096 && size <= 8192);

    const entry = createEntry({
      gateway: gatewayUrl,
      token,
      assets: new Map(),
      size,
      cooldownMs: 0,
      batchMs: 0,
      directory: doc
    });
    const url = `${await listen(entry, servers)}/ohttp`;

    async function read(offset) {
      const page = await exchange(action(offset), keyConfig, url, now());
      assert.equal(page.version, doc.version);
      return checkPage(page, offset, expected, doc, approved, now());
    }

    const warmup = performance.now();
    await read(0);
    const warmupMs = round(elapsed(warmup));
    const pages = Math.ceil(expected.length / 10);
    const latencies = [];
    const errors = {};
    let next = 0;
    let proofs = 0;
    const start = performance.now();

    async function worker() {
      while (next < config.reads) {
        const index = next++;
        const offset = Math.floor(index * pages / config.reads) * 10;
        const before = performance.now();
        try {
          const count = await read(offset);
          proofs += count;
          latencies.push(elapsed(before));
        } catch (error) {
          const name = error instanceof assert.AssertionError ? 'AssertionError'
            : error?.name === 'TimeoutError' ? 'TimeoutError' : 'ReadError';
          errors[name] = (errors[name] ?? 0) + 1;
        }
      }
    }

    await Promise.all(Array.from({ length: config.concurrency }, () => worker()));
    const ms = elapsed(start);
    latencies.sort((a, b) => a - b);
    const percentile = p => latencies.length
      ? round(latencies[Math.ceil(latencies.length * p) - 1])
      : null;
    return {
      requests: config.reads,
      concurrency: config.concurrency,
      successful: latencies.length,
      failed: config.reads - latencies.length,
      successPercent: round(100 * latencies.length / config.reads),
      verifiedProofs: proofs,
      requestBytes: size,
      warmupMs,
      ms: round(ms),
      successfulPerSecond: rate(latencies.length, ms),
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      maxMs: percentile(1),
      errors
    };
  } finally {
    const results = await Promise.allSettled(servers.reverse().map(stop));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}

async function benchmark() {
  const config = settings();
  if (process.env.NODE_USE_ENV_PROXY === '1' ||
      process.execArgv.includes('--use-env-proxy') ||
      /(?:^|\s)--use-env-proxy(?:\s|$)/.test(process.env.NODE_OPTIONS ?? '')) {
    throw Error('Run without environment proxy support for loopback isolation');
  }

  const start = performance.now();
  const stores = [];
  const metrics = {
    benchmark: 'Blurit 0.5.0',
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      parallelism: availableParallelism()
    },
    config,
    storage: 'sqlite-memory',
    memoryBytes: { start: memory() }
  };

  // Freeze protocol time independently of the monotonic measurement clock.
  let instant = Math.floor(Date.now() / 60000) * 60000;
  const now = () => instant;

  try {
    const setup = performance.now();
    const publishers = Array.from({ length: config.origins }, () => {
      const pem = generateKey();
      return { pem, signer: identity(pem) };
    });
    const mirrorPem = generateKey();
    const mirrorSigner = identity(mirrorPem);
    const nodes = publishers.map(({ signer }) => ({ origin: signer.origin }));
    const approved = new Set(nodes.map(node => node.origin));
    assert.equal(approved.size, config.origins);
    assert.ok(!approved.has(mirrorSigner.origin));

    const doc = {
      network: 'scale',
      version: 1,
      expires: instant + 3 * TTL,
      nodes
    };
    const mesh = { ...doc, fingerprint: 'scale-local-fixture' };

    async function database(origin, peers) {
      const store = await openStore({ sqlite: ':memory:', origin, peers, mesh });
      stores.push(store);
      return store;
    }

    for (const publisher of publishers) {
      const { origin } = publisher.signer;
      publisher.store = await database(origin, [...approved].filter(peer => peer !== origin));
      publisher.routes = meshRoutes({
        doc, store: publisher.store, origin, pem: publisher.pem, now
      });
    }

    const mirror = await database(mirrorSigner.origin, [...approved]);
    const federation = meshRoutes({
      doc, store: mirror, origin: mirrorSigner.origin, pem: mirrorPem, now
    });
    metrics.setupMs = round(elapsed(setup));
    metrics.memoryBytes.setup = memory();

    const expected = [];
    const publishing = performance.now();
    for (const [index, publisher] of publishers.entries()) {
      for (let i = 0; i < config.events; i++) {
        const text = `Synthetic publisher ${index + 1} post ${i + 1}`;
        const event = await publisher.store.publish(seq =>
          publisher.signer.post(text, now(), seq));
        assert.equal(event.seq, i + 1);
        expected.push(event);
      }
    }
    metrics.publish = phase(expected.length, publishing);
    metrics.memoryBytes.published = memory();

    const signing = performance.now();
    for (const publisher of publishers) {
      const copy = await publisher.routes.snapshot(publisher.signer.origin);
      assert.equal(copy.events.length, config.events);
      assert.equal(copy.revision, config.events);
      publisher.snapshot = copy;
    }
    metrics.snapshots = phase(publishers.length, signing);

    const importing = performance.now();
    let imported = 0;
    for (const publisher of publishers) {
      assert.equal(await mirror.mergeSnapshot(publisher.snapshot, now()), true);
      imported += publisher.snapshot.events.length;
    }
    assert.equal(imported, config.origins * config.events);
    metrics.import = phase(imported, importing);
    metrics.memoryBytes.imported = memory();

    expected.sort((a, b) =>
      b.created - a.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    assert.equal(new Set(expected.map(event => event.id)).size, imported);

    const pagination = performance.now();
    let pages = 0;
    let proofs = 0;
    for (let offset = 0; offset < expected.length; offset += 10) {
      const page = await federation.page(offset);
      proofs += await checkPage(page, offset, expected, doc, approved, now());
      pages++;
    }
    assert.equal(proofs, imported);
    assert.deepEqual(await federation.page(expected.length), { posts: [], more: false });
    metrics.pagination = { ...phase(proofs, pagination), pages, verifiedProofs: proofs };
    metrics.memoryBytes.paginated = memory();

    metrics.ohttp = await loopback({
      store: mirror,
      signer: mirrorSigner,
      federation,
      doc,
      approved,
      now,
      expected,
      config
    });
    metrics.memoryBytes.ohttp = memory();

    const removal = performance.now();
    instant += 1000;
    const victim = expected[0];
    const owner = publishers.find(p => p.signer.origin === victim.origin);
    const tombstone = await owner.store.remove(victim.id,
      (seq, old) => owner.signer.remove(old, seq), now());
    assert.equal(tombstone.kind, 'remove');
    const updated = await owner.routes.snapshot(victim.origin);
    assert.equal(updated.revision, config.events + 1);
    assert.equal(updated.events.length, config.events);
    assert.equal(await mirror.mergeSnapshot(updated, now()), true);
    await assert.rejects(mirror.mergeSnapshot(owner.snapshot, now()));
    const stored = await mirror.get(victim.id);
    assert.equal(stored.kind, 'remove');
    assert.equal(stored.sig, tombstone.sig);
    const remaining = expected.slice(1);
    const feed = await mirror.feed(now(), imported + 1);
    assert.equal(feed.length, remaining.length);
    for (const [index, event] of feed.entries()) {
      assert.equal(event.id, remaining[index].id);
    }
    await checkPage(await federation.page(0), 0, remaining, doc, approved, now());
    metrics.removal = {
      ms: round(elapsed(removal)),
      removed: 1,
      remaining: feed.length,
      rollbackRejected: true
    };
    metrics.memoryBytes.removed = memory();
    metrics.ok = metrics.ohttp.failed === 0;
  } finally {
    const results = await Promise.allSettled(stores.map(store => store.close()));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  metrics.memoryBytes.closed = memory();
  metrics.memoryBytes.peakRss = process.resourceUsage().maxRSS * 1024;
  metrics.totalMs = round(elapsed(start));
  return metrics;
}

try {
  const metrics = await benchmark();
  process.stdout.write(JSON.stringify(metrics, null, 2) + '\n');
  if (!metrics.ok) process.exitCode = 1;
} catch (error) {
  const message = error instanceof assert.AssertionError
    ? 'Benchmark correctness assertion failed'
    : String(error?.message ?? error);
  process.stdout.write(JSON.stringify({ ok: false, error: message }, null, 2) + '\n');
  process.exitCode = 1;
}
