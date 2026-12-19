import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import { test } from 'node:test';
import { getJSON } from './outbound.js';

const BASE = 'https://relay.public-domain.org';
const IDENTITY = '/relay/v4/identity';
const KEY = 'a'.repeat(41) + '_-';
const LOCAL = { local: true };

async function server(t, handler) {
  const instance = http.createServer(handler);
  instance.listen(0, '127.0.0.1');
  await once(instance, 'listening');
  t.after(() => new Promise(resolve => {
    instance.close(resolve);
    instance.closeAllConnections();
  }));
  return `http://127.0.0.1:${instance.address().port}`;
}

function simulate(t, answers) {
  const requests = [];
  const lookup = t.mock.method(dns, 'lookup', async (hostname, options) => {
    assert.equal(hostname, 'relay.public-domain.org');
    assert.deepEqual(options, { family: 4, all: true });
    return answers;
  });
  t.mock.method(https, 'request', options => {
    requests.push(options);
    throw new Error('Simulated connection');
  });
  return { lookup, requests };
}

test('accepts canonical relay paths and sends a direct GET', async t => {
  const paths = [
    IDENTITY,
    '/relay/v4/introductions',
    `/relay/v2/snapshot/${KEY}`,
    `/relay/v4/delta/${KEY}/0`,
    `/relay/v4/delta/${KEY}/123`,
    `/relay/v4/delta/${KEY}/${Number.MAX_SAFE_INTEGER}`,
  ];
  const received = [];
  const base = await server(t, (req, res) => {
    received.push({ method: req.method, path: req.url, headers: req.headers });
    res.setHeader('Content-Type', 'application/json; charset=UTF-8');
    res.setHeader('Set-Cookie', 'session=ignored');
    res.end(JSON.stringify({ path: req.url, text: 'hello 🌍' }));
  });

  for (const path of paths) {
    assert.deepEqual(await getJSON(base, path, LOCAL), { path, text: 'hello 🌍' });
  }
  assert.deepEqual(received.map(item => item.path), paths);
  for (const { method, headers } of received) {
    assert.equal(method, 'GET');
    assert.equal(headers.accept, 'application/json');
    assert.equal(headers['accept-encoding'], 'identity');
    assert.equal(headers.connection, 'close');
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.authorization, undefined);
    assert.equal(headers['proxy-authorization'], undefined);
  }
});

test('rejects noncanonical public origins before DNS', async t => {
  const { lookup, requests } = simulate(t, []);
  for (const base of [
    null, {}, 123, '', 'relay.public-domain.org',
    'http://relay.public-domain.org',
    'https://127.0.0.1', 'https://8.8.8.8', 'https://[::1]',
    'https://2130706433', 'https://0x7f.1', 'https://localhost',
    'https://relay.localhost', 'https://relay.local', 'https://relay.internal',
    'https://relay.invalid', 'https://relay.test', 'https://relay.onion',
    'https://example.com', 'https://relay.example.org',
    'https://singlelabel', 'https://-bad.org', 'https://bad-.org',
    'https://bad..org', 'https://bad_name.org', 'https://RELAY.org',
    `https://${'a'.repeat(64)}.org`,
    'https://user:pass@relay.public-domain.org',
    'https://user@relay.public-domain.org',
    'https://relay.public-domain.org@127.0.0.1',
    'https://relay%2epublic-domain.org',
    ` ${BASE}`, `${BASE} `, `${BASE}\n`, `${BASE}.`,
    `${BASE}/`, `${BASE}/path`, `${BASE}?x`, `${BASE}#x`,
    `${BASE}:443`, `${BASE}:8443`, `${BASE}\\anything`,
  ]) {
    await assert.rejects(getJSON(base, IDENTITY), TypeError);
  }
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(requests.length, 0);
});

test('local mode exclusively permits exact loopback HTTP origins', async t => {
  const { lookup, requests } = simulate(t, []);
  const local = 'http://127.0.0.1:8080';
  await assert.rejects(getJSON(local, IDENTITY), TypeError);
  for (const base of [
    BASE, 'http://localhost:8080', 'http://127.1:8080',
    'http://127.0.0.2:8080', 'http://0.0.0.0:8080', 'http://[::1]:8080',
    'https://127.0.0.1:8080', 'http://127.0.0.1', 'http://127.0.0.1:0',
    'http://127.0.0.1:08080', 'http://127.0.0.1:65536',
    'http://user@127.0.0.1:8080', `${local}/`, `${local}?x`,
    `${local}#x`, `${local}\n`,
  ]) {
    await assert.rejects(getJSON(base, IDENTITY, LOCAL), TypeError);
  }
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(requests.length, 0);
});

test('rejects noncanonical paths and invalid options before DNS', async t => {
  const { lookup, requests } = simulate(t, []);
  for (const path of [
    null, {}, '', '/', '/relay/v4', '/relay/v4/Identity',
    `${IDENTITY}/`, `${IDENTITY}?a=1`, `${IDENTITY}#fragment`,
    `${IDENTITY}\n`, `${IDENTITY}\r\nX-Test: 1`,
    '//relay/v4/identity', '/relay/v4/../v4/identity',
    '/relay/v4/%69dentity', `${BASE}${IDENTITY}`,
    `/relay/v2/snapshot/${KEY.slice(1)}`,
    `/relay/v2/snapshot/${KEY}a`,
    `/relay/v2/snapshot/${KEY.slice(1)}=`,
    `/relay/v2/snapshot/${KEY.slice(1)}+`,
    `/relay/v4/snapshot/${KEY}`,
    `/relay/v2/delta/${KEY}/1`,
    ...['', '-1', '+1', '01', '1.0', '1e3', '9007199254740992', '1/', '1?x']
      .map(revision => `/relay/v4/delta/${KEY}/${revision}`),
  ]) {
    await assert.rejects(getJSON(BASE, path), TypeError);
  }

  for (const options of [
    { local: 1 }, { local: 'true' }, { local: null },
    { limit: 0 }, { limit: -1 }, { limit: Infinity }, { limit: 1.5 },
    { limit: Number.MAX_SAFE_INTEGER + 1 },
    { timeout: 0 }, { timeout: -1 }, { timeout: 0.5 },
    { timeout: NaN }, { timeout: 2147483648 },
  ]) {
    await assert.rejects(getJSON(BASE, IDENTITY, options), TypeError);
  }
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(requests.length, 0);
});

test('rejects private, reserved, malformed and mixed DNS answers', async t => {
  const answers = [];
  const { lookup, requests } = simulate(t, answers);
  const unsafe = [
    '0.0.0.0', '0.255.255.255', '10.0.0.1', '10.255.255.255',
    '100.64.0.0', '100.127.255.255', '127.0.0.1', '127.255.255.255',
    '169.254.169.254', '172.16.0.0', '172.31.255.255',
    '192.0.0.1', '192.0.2.1', '192.31.196.1', '192.52.193.1',
    '192.88.99.1', '192.168.1.1', '192.175.48.1',
    '198.18.0.0', '198.19.255.255', '198.51.100.1', '203.0.113.1',
    '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
    '::1', '::ffff:8.8.8.8', '127.1', '8.8.8.999', '08.8.8.8', '', null,
  ];

  await assert.rejects(getJSON(BASE, IDENTITY), /IPv4/);
  for (const address of unsafe) {
    answers.splice(0, answers.length, { family: 4, address });
    await assert.rejects(getJSON(BASE, IDENTITY), /IPv4/);
    answers.unshift({ family: 4, address: '8.8.8.8' });
    await assert.rejects(getJSON(BASE, IDENTITY), /IPv4/);
  }

  answers.splice(0, answers.length, { family: 6, address: '2606:4700:4700::1111' });
  await assert.rejects(getJSON(BASE, IDENTITY), /IPv4/);
  answers.push({ family: 4, address: '1.1.1.1' });
  await assert.rejects(getJSON(BASE, IDENTITY), /IPv4/);
  assert.equal(lookup.mock.callCount(), unsafe.length * 2 + 3);
  assert.equal(requests.length, 0);
});

test('pins a validated IPv4 while retaining TLS hostname verification', async t => {
  const answers = [
    { family: 4, address: '8.8.8.8' },
    { family: 4, address: '1.1.1.1' },
  ];
  const { lookup, requests } = simulate(t, answers);
  await assert.rejects(getJSON(BASE, IDENTITY), /Simulated connection/);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(requests.length, 1);

  const options = requests[0];
  assert.equal(options.hostname, 'relay.public-domain.org');
  assert.equal(options.servername, options.hostname);
  assert.equal(options.port, 443);
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.checkServerIdentity, undefined);
  assert.equal(options.agent, false);
  assert.equal(options.family, 4);
  assert.equal(options.autoSelectFamily, false);
  assert.equal(options.method, 'GET');
  assert.equal(options.path, IDENTITY);
  assert.equal(options.auth, undefined);

  answers[0].address = '127.0.0.1';
  options.lookup(options.hostname, {}, (error, address, family) => {
    assert.ifError(error);
    assert.equal(address, '8.8.8.8');
    assert.equal(family, 4);
  });
  options.lookup(options.hostname, { all: true }, (error, addresses) => {
    assert.ifError(error);
    assert.deepEqual(addresses, [{ address: '8.8.8.8', family: 4 }]);
  });
  options.lookup('different.org', {}, error => assert.ok(error));
  assert.equal(lookup.mock.callCount(), 1);
});

test('permits public addresses adjacent to restricted ranges', async t => {
  const answers = [];
  const { requests } = simulate(t, answers);
  const addresses = [
    '1.1.1.1', '8.8.8.8', '100.63.255.255', '100.128.0.0',
    '169.253.255.255', '169.255.0.0', '172.15.255.255', '172.32.0.0',
    '192.0.1.1', '192.169.0.1', '198.17.255.255', '198.20.0.0',
    '223.255.255.254',
  ];
  for (const address of addresses) {
    answers[0] = { family: 4, address };
    await assert.rejects(getJSON(BASE, IDENTITY), /Simulated connection/);
  }
  assert.equal(requests.length, addresses.length);
});

test('DNS failures and timeouts never initiate a connection', async t => {
  const request = t.mock.method(https, 'request', () => {
    throw new Error('Unexpected connection');
  });
  const lookup = t.mock.method(dns, 'lookup', async () => {
    throw new Error('DNS failure');
  });
  await assert.rejects(getJSON(BASE, IDENTITY), /DNS failure/);

  let release;
  lookup.mock.mockImplementation(() => new Promise(resolve => {
    release = resolve;
  }));
  await assert.rejects(getJSON(BASE, IDENTITY, { timeout: 30 }), /timed out/);
  release([{ family: 4, address: '8.8.8.8' }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(request.mock.callCount(), 0);
});

test('rejects redirects and unsuccessful statuses without retries', async t => {
  let status;
  let count = 0;
  const base = await server(t, (_req, res) => {
    count++;
    res.writeHead(status, {
      'Content-Type': 'application/json',
      Location: IDENTITY,
    });
    res.end('{}');
  });

  for (status of [201, 204, 206, 301, 302, 303, 307, 308, 400, 429, 500, 503]) {
    const before = count;
    await assert.rejects(getJSON(base, IDENTITY, LOCAL), /HTTP status/);
    assert.equal(count, before + 1);
  }
});

test('requires a single JSON content type and uncompressed UTF-8', async t => {
  let headers;
  const base = await server(t, (_req, res) => {
    res.writeHead(200, headers);
    res.end('{}');
  });

  for (const type of [
    undefined, 'text/plain', 'text/json', 'application/jsonp',
    'application/json; charset=latin1', 'application/json; foo=bar',
    ['application/json', 'application/json'],
  ]) {
    headers = type === undefined ? {} : { 'Content-Type': type };
    await assert.rejects(getJSON(base, IDENTITY, LOCAL), /application\/json/);
  }

  headers = { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' };
  await assert.rejects(getJSON(base, IDENTITY, LOCAL), /encoding/);

  headers = { 'Content-Type': 'Application/JSON; Charset="UTF-8"' };
  assert.deepEqual(await getJSON(base, IDENTITY, LOCAL), {});
});

test('bounds declared and chunked response sizes in bytes', async t => {
  let chunked = false;
  const base = await server(t, (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (chunked) {
      res.write('"');
      res.write('🌍');
      res.end('"');
    } else {
      res.end('"🌍"');
    }
  });

  for (chunked of [false, true]) {
    assert.equal(await getJSON(base, IDENTITY, { ...LOCAL, limit: 6 }), '🌍');
    await assert.rejects(
      getJSON(base, IDENTITY, { ...LOCAL, limit: 5 }),
      /too large/,
    );
  }
});

test('rejects oversized declared bodies before reading them', async t => {
  const base = await server(t, (_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': '65537',
    });
    res.flushHeaders();
  });
  await assert.rejects(getJSON(base, IDENTITY, LOCAL), /too large/);
});

test('rejects invalid JSON, malformed UTF-8 and incomplete responses', async t => {
  let body;
  const base = await server(t, (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (body === null) {
      res.setHeader('Content-Length', '20');
      res.write('{}');
      setImmediate(() => res.destroy());
      return;
    }
    res.end(body);
  });

  for (body of [
    '', ' ', '{', '{}{}', 'null trailing', 'NaN', '\uFEFF{}',
    Buffer.from([0x22, 0xc3, 0x28, 0x22]), null,
  ]) {
    await assert.rejects(getJSON(base, IDENTITY, LOCAL));
  }

  for (body of ['null', 'false', '0', '[]', '{"ok":true}']) {
    assert.deepEqual(await getJSON(base, IDENTITY, LOCAL), JSON.parse(body));
  }
});

test('enforces an overall deadline while receiving a slow response', async t => {
  let count = 0;
  const base = await server(t, (_req, res) => {
    count++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('[');
    const timer = setInterval(() => res.write(' '), 10);
    res.on('close', () => clearInterval(timer));
  });

  await assert.rejects(
    getJSON(base, IDENTITY, { ...LOCAL, timeout: 150 }),
    /timed out/,
  );
  assert.equal(count, 1);
});
