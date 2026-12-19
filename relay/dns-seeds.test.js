import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { directoryPayload, discover, verifyDirectory } from './directory.js';
import { parseSeeds, resolveSeeds } from './dns-seeds.js';

const keys = Array.from({ length: 3 }, () => generateKeyPairSync('ed25519'));
const trust = {
  network: 'dns-test',
  minimum: 1,
  keys: keys.map(({ publicKey }) => publicKey.export({ format: 'jwk' }).x)
};
const a = 'https://publisher.example';
const b = 'https://backup.example';
const manual = 'https://manual.example';
const dns = ['seed1.example', 'seed2.example'];
const txt = url => [`blurit-v2=${url}`];

function signed({
  issued = Date.now() - 1000,
  expires = issued + 60_000,
  version = 1,
  urls = [a, b]
} = {}) {
  const doc = {
    v: 2, network: trust.network, version, issued, expires,
    nodes: urls.map((url, i) => ({
      origin: randomBytes(32).toString('base64url'),
      url,
      entry: `https://entry${i}.example`,
      config: randomBytes(76).toString('base64')
    })),
    signatures: []
  };
  const payload = directoryPayload(doc);
  doc.signatures = keys.slice(0, 2).map(({ privateKey }, i) => ({
    key: trust.keys[i],
    sig: sign(null, payload, privateKey).toString('base64url')
  }));
  return doc;
}

function resolver(resolveTxt) {
  return () => ({ resolveTxt, cancel() {} });
}

test('legacy arrays and explicit configuration preserve manual order', () => {
  assert.deepEqual(parseSeeds([manual, a]), { urls: [manual, a], dns: [] });
  assert.deepEqual(parseSeeds({ urls: [], dns: ['Seed1.Example'] }),
    { urls: [], dns: ['seed1.example'] });
  assert.deepEqual(parseSeeds(['http://127.0.0.1:8080']),
    { urls: ['http://127.0.0.1:8080'], dns: [] });
});

test('reject malformed configuration and ambiguous DNS names', () => {
  for (const input of [
    null, false, 'seed.example', [], {}, { urls: [] }, { dns },
    { urls: [], dns: [] }, { urls: [a], dns, extra: true },
    { urls: [a], dns: 'seed.example' }, { urls: [a, a], dns },
    { urls: [a], dns: ['seed.example', 'SEED.EXAMPLE'] },
    { urls: [a], dns: Array.from({ length: 9 }, (_, i) => `s${i}.example`) },
    Array.from({ length: 17 }, (_, i) => `https://p${i}.example`),
    [a, 'http://127.0.0.1:9000'], [a + '/'], ['http://publisher.example'],
    ['https://user@publisher.example'], ['https://publisher.onion'],
    [null], new Array(1)
  ]) assert.throws(() => parseSeeds(input));

  for (const name of [
    '', '.', 'localhost', 'seed.localhost', 'seed.onion', 'a..example',
    '.seed.example', 'seed.example.', '-seed.example', 'seed-.example',
    '_seed.example', '*.example', 'seed.example:53', 'https://seed.example',
    'seed.example/path', 'seed.example\n', ' seed.example', 'sèed.example',
    '127.0.0.1', '127.1', '[::1]', '0x7f.0x1', 'seed.123',
    `${'a'.repeat(64)}.example`, `${'a'.repeat(63)}.`.repeat(4) + 'example',
    null, 42
  ]) assert.throws(() => parseSeeds({ urls: [a], dns: [name] }));
});

test('no TXT queries without consent or a verified prior directory', async () => {
  let calls = 0;
  const createResolver = () => {
    calls++;
    throw new Error('Unexpected DNS lookup');
  };
  const current = signed();
  for (const seeds of [[manual], { urls: [manual], dns: [] }]) {
    assert.deepEqual(await resolveSeeds({ trust, current, seeds, createResolver }),
      [manual]);
  }
  assert.deepEqual(await resolveSeeds({
    trust, seeds: { urls: [manual], dns }, createResolver
  }), [manual]);
  await assert.rejects(resolveSeeds({
    trust, seeds: { urls: [], dns }, createResolver
  }), /Explicit seeds/);
  assert.equal(calls, 0);
});

test('reject untrusted, future and tampered directories before DNS or fetch', async () => {
  let queries = 0, fetches = 0;
  const createResolver = resolver(async () => {
    queries++;
    return [txt(a)];
  });
  const tampered = signed();
  tampered.nodes[0].url = 'https://attacker.example';
  const invalid = signed();
  invalid.signatures[0].sig = randomBytes(64).toString('base64url');
  for (const current of [
    tampered, invalid, { ...signed(), signatures: [] },
    { ...signed(), network: 'wrong' }, signed({ issued: Date.now() + 60_000 })
  ]) {
    await assert.rejects(async () => {
      const seeds = await resolveSeeds({
        trust, current, seeds: { urls: [manual], dns }, createResolver
      });
      await discover({ trust, current, seeds, fetcher: async () => { fetches++; } });
    });
  }
  assert.equal(queries, 0);
  assert.equal(fetches, 0);
});

test('expired signed directory permits only exact publisher URLs', async () => {
  const current = signed({ issued: Date.now() - 120_000 });
  await assert.rejects(verifyDirectory(current, trust), /Expired/);
  const queried = [];
  const createResolver = resolver(async name => {
    queried.push(name);
    return name === 'seed1.example.' ? [
      txt('https://attacker.example'), txt(current.nodes[0].entry),
      txt(a + '/'), txt(a + ':443'), txt(a + '?x'), txt(a + '#x'),
      txt('https://user@publisher.example'), txt('https://PUBLISHER.example'),
      txt('http://127.0.0.1:1234'), txt(a + '\n'),
      ['other=' + a], [' blurit-v2=' + a], ['blurit-v2= ' + a],
      ['blurit-v2=', 42], null, [], ['x'.repeat(256)],
      ['blurit-', 'v2=https://pub', 'lisher.example'], txt(a)
    ] : [txt(b), txt(a)];
  });
  const seeds = await resolveSeeds({
    trust, current, seeds: { urls: [manual], dns }, createResolver
  });
  assert.deepEqual(queried, dns.map(name => name + '.'));
  assert.deepEqual(seeds, [manual, a, b]);
});

test('DNS cannot introduce IP literals or loopback HTTP publishers', async () => {
  const ip = 'https://127.0.0.1';
  const current = signed({ urls: [ip, b] });
  const seeds = await resolveSeeds({
    trust, current, seeds: { urls: [manual], dns },
    createResolver: resolver(async () => [txt(ip), txt(b)])
  });
  assert.deepEqual(seeds, [manual, b]);
});

test('queries run in parallel, cancel on timeout and retain manual fallback', async () => {
  const started = [];
  let cancelled = 0;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const createResolver = () => ({
    async resolveTxt(name) {
      started.push(name);
      if (started.length === 1) return pending;
      if (started.length === 2) {
        release([txt(a)]);
        throw new Error('SERVFAIL');
      }
      return new Promise(() => {});
    },
    cancel() { cancelled++; }
  });
  const seeds = await resolveSeeds({
    trust, current: signed(),
    seeds: { urls: [manual], dns: [...dns, 'slow.example'] },
    createResolver, timeout: 30
  });
  assert.equal(started.length, 3);
  assert.equal(cancelled, 3);
  assert.deepEqual(seeds, [manual, a]);
});

test('resolver failures and excessive answers stay bounded', async () => {
  const current = signed();
  for (const createResolver of [
    () => { throw new Error('Unavailable'); },
    resolver(async () => { throw new Error('NXDOMAIN'); }),
    resolver(async () => null),
    resolver(async () => [...Array.from({ length: 32 }, () => ['invalid']), txt(a)]),
    resolver(async () => [[...Array(8).fill(''), ...txt(a)]])
  ]) {
    assert.deepEqual(await resolveSeeds({
      trust, current, seeds: { urls: [manual], dns }, createResolver
    }), [manual]);
  }
  const urls = Array.from({ length: 15 }, (_, i) => `https://m${i}.example`);
  assert.deepEqual(await resolveSeeds({
    trust, current, seeds: { urls, dns },
    createResolver: resolver(async () => [txt(a), txt(b)])
  }), [...urls, a]);
});

test('expired directory can bootstrap a new signed directory but cannot be reused', async () => {
  const current = signed({ issued: Date.now() - 120_000 });
  const next = signed({ version: 2 });
  const seeds = await resolveSeeds({
    trust, current, seeds: { urls: [], dns },
    createResolver: resolver(async () => [txt(a), txt('https://unknown.example')])
  });
  assert.deepEqual(seeds, [a]);
  const fetched = [];
  const found = await discover({
    trust, current, seeds,
    fetcher: async url => {
      fetched.push(url);
      return Response.json(next);
    }
  });
  assert.deepEqual(fetched, [`${a}/relay/v2/directory`]);
  assert.equal(found.version, 2);
  await assert.rejects(discover({
    trust, current, seeds, fetcher: async () => Response.json(current)
  }), /No valid directory/);
});
