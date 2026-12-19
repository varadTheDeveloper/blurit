import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createEntry } from './entry.js';

const frontend = 'https://board.example';
const peer = 'https://entry.example';
const loopback = 'http://127.0.0.1:5173';
const discovery = '/relay/v2/directory';
const directory = {
  expires: Date.now() + 3600000,
  nodes: [{ entry: peer, url: 'https://publisher.example', config: 'public' }],
  signature: 'test-signature'
};
const assets = new Map([
  ['/', { type: 'text/html', body: 'home' }],
  ['/app.js', { type: 'text/javascript', body: 'app' }],
  ['/style.css', { type: 'text/css', body: 'style' }]
]);

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function setup(t, overrides = {}) {
  const forwarded = [];
  const gateway = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    forwarded.push({ headers: req.headers, body: Buffer.concat(chunks) });
    res.writeHead(200, { 'Content-Type': 'message/ohttp-res' });
    res.end('reply');
  });
  const app = createEntry({
    gateway,
    token: 'test-token',
    assets,
    size: 4,
    cooldownMs: 0,
    batchMs: 0,
    directory,
    frontendOrigins: [frontend, loopback],
    ...overrides
  });
  const base = await listen(t, app);
  return { base, forwarded };
}

function post(base, origin, headers = {}) {
  return fetch(base + '/ohttp', {
    method: 'POST',
    headers: {
      'Content-Type': 'message/ohttp-req',
      ...(origin === undefined ? {} : { Origin: origin }),
      ...headers
    },
    body: 'ping'
  });
}

function options(base, path, origin, method, requested) {
  const headers = {};
  if (origin !== undefined) headers.Origin = origin;
  if (method !== undefined) headers['Access-Control-Request-Method'] = method;
  if (requested !== undefined) headers['Access-Control-Request-Headers'] = requested;
  return fetch(base + path, { method: 'OPTIONS', headers });
}

function checkHeaders(response, origin = null) {
  const h = response.headers;
  assert.equal(h.get('access-control-allow-origin'), origin);
  assert.equal(h.get('access-control-allow-credentials'), null);
  assert.equal(h.get('set-cookie'), null);
  assert.match(h.get('cache-control'), /\bno-store\b/);
  assert.equal(h.get('pragma'), 'no-cache');
  assert.equal(h.get('etag'), null);
  if (origin !== null) {
    assert.match(h.get('vary'), /\bOrigin\b/i);
    assert.notEqual(origin, '*');
  }
}

test('frontend origins require exact canonical bare origins', () => {
  for (const value of [
    '', '*', 'null', 'https://*', 'https://*.example',
    'https://board.example/', 'https://board.example/path',
    'https://board.example?', 'https://board.example#fragment',
    'https://user@board.example', 'https://user:pass@board.example',
    'https://BOARD.example', 'HTTPS://board.example',
    'https://board.example:443', 'https://board.example:0',
    'https://board.example:65536', 'https://board.example.',
    'https://board..example', 'https://-board.example',
    'https://board_example', 'https://board.example,https://other.example',
    ' https://board.example', 'https://board.example ',
    'https://board.example\n', 'https://example.onion',
    'https://example.onion:8443', 'https://onion',
    'http://board.example', 'http://localhost:5173',
    'http://127.0.0.1', 'http://127.0.0.1:80',
    'http://127.0.0.1:0', 'http://127.0.0.1:05173',
    'http://127.0.0.2:5173', 'http://[::1]:5173',
    'http://127.1:5173', 'ftp://board.example',
    null, 42, {}, new URL(frontend)
  ]) {
    assert.throws(
      () => createEntry({ size: 4, frontendOrigins: [value] }),
      /Invalid FRONTEND_ORIGINS/,
      String(value)
    );
  }
  for (const origins of [frontend, null, {}, new Array(1)]) {
    assert.throws(
      () => createEntry({ size: 4, frontendOrigins: origins }),
      /Invalid FRONTEND_ORIGINS/
    );
  }
  assert.doesNotThrow(() => createEntry({
    size: 4,
    batchMs: 0,
    frontendOrigins: [frontend, loopback, 'https://board.example:8443']
  }));
});

test('configured sites and signed entries can discover and submit', async t => {
  const { base, forwarded } = await setup(t);
  for (const origin of [frontend, peer, loopback]) {
    const get = await fetch(base + discovery, { headers: { Origin: origin } });
    assert.equal(get.status, 200);
    checkHeaders(get, origin);
    assert.match(get.headers.get('content-type'), /^application\/json\b/);
    assert.deepEqual(await get.json(), directory);

    const response = await post(base, origin);
    assert.equal(response.status, 200);
    checkHeaders(response, origin);
    assert.equal(response.headers.get('content-type'), 'message/ohttp-res');
    assert.equal(await response.text(), 'reply');
  }
  assert.equal(forwarded.length, 3);
  for (const { headers, body } of forwarded) {
    assert.equal(headers.authorization, 'Bearer test-token');
    assert.equal(headers.origin, undefined);
    assert.equal(headers.cookie, undefined);
    assert.equal(body.toString(), 'ping');
  }
});

test('preflights allow only the route method and required headers', async t => {
  const { base, forwarded } = await setup(t);
  for (const origin of [frontend, peer, loopback]) {
    for (const [path, method, requested] of [
      ['/ohttp', 'POST', 'content-type'],
      ['/ohttp', 'POST', 'Content-Type'],
      [discovery, 'GET', undefined]
    ]) {
      const response = await options(base, path, origin, method, requested);
      assert.equal(response.status, 204);
      checkHeaders(response, origin);
      assert.equal(response.headers.get('access-control-allow-methods'), method);
      assert.equal(response.headers.get('access-control-allow-headers'),
        method === 'POST' ? 'Content-Type' : null);
      assert.equal(response.headers.get('access-control-max-age'), '0');
      assert.match(response.headers.get('vary'), /Access-Control-Request-Method/i);
      assert.match(response.headers.get('vary'), /Access-Control-Request-Headers/i);
      assert.equal(await response.text(), '');
    }
  }
  for (const [path, origin, method, requested] of [
    ['/ohttp', frontend, 'GET'],
    ['/ohttp', frontend, 'DELETE'],
    ['/ohttp', frontend, undefined],
    ['/ohttp', undefined, 'POST'],
    ['/ohttp', frontend, 'POST', 'Authorization'],
    ['/ohttp', frontend, 'POST', 'content-type, x-extra'],
    ['/ohttp', frontend, 'POST', '*'],
    [discovery, frontend, 'POST'],
    [discovery, frontend, 'GET', 'Content-Type'],
    [discovery, frontend, 'GET', 'Authorization'],
    ['/app.js', frontend, 'GET'],
    ['/ohttp?x=1', frontend, 'POST']
  ]) {
    const response = await options(base, path, origin, method, requested);
    assert.equal(response.status, 403);
    checkHeaders(response);
  }
  assert.equal(forwarded.length, 0);
});

test('untrusted origins are rejected before forwarding', async t => {
  const { base, forwarded } = await setup(t);
  for (const origin of [
    'null', '*', 'https://evil.example', frontend + '.evil.example',
    frontend + '/', frontend + ':443', 'https://BOARD.example',
    'https://publisher.example', 'http://127.0.0.1:5174',
    'https://hidden.onion', frontend + ', ' + peer
  ]) {
    for (const response of [
      await post(base, origin),
      await fetch(base + discovery, { headers: { Origin: origin } }),
      await options(base, '/ohttp', origin, 'POST', 'content-type'),
      await options(base, discovery, origin, 'GET')
    ]) {
      assert.equal(response.status, 403);
      checkHeaders(response);
    }
  }
  assert.equal(forwarded.length, 0);
});

test('other routes and incorrect methods never grant CORS', async t => {
  const { base, forwarded } = await setup(t);
  for (const path of ['/', '/app.js', '/style.css', '/unknown', discovery + '?x=1']) {
    const response = await fetch(base + path, { headers: { Origin: frontend } });
    assert.equal(response.status, 403);
    checkHeaders(response);
  }
  for (const [path, method] of [['/ohttp', 'GET'], [discovery, 'POST'], [discovery, 'HEAD']]) {
    const response = await fetch(base + path, { method, headers: { Origin: frontend } });
    assert.equal(response.status, 404);
    checkHeaders(response);
  }
  assert.equal(forwarded.length, 0);
});

test('same-origin access and originless loopback requests remain available', async t => {
  const { base, forwarded } = await setup(t, { frontendOrigins: [] });
  for (const origin of [base, undefined]) {
    const headers = origin ? { Origin: origin } : {};
    const get = await fetch(base + discovery, { headers });
    assert.equal(get.status, 200);
    checkHeaders(get);
    assert.deepEqual(await get.json(), directory);
    const asset = await fetch(base + '/', { headers });
    assert.equal(asset.status, 200);
    checkHeaders(asset);
    assert.equal(await asset.text(), 'home');
    const response = await post(base, origin);
    assert.equal(response.status, 200);
    checkHeaders(response);
    assert.equal(await response.text(), 'reply');
  }
  assert.equal(forwarded.length, 2);
});

test('no directory leaves discovery unavailable and preserves demo posts', async t => {
  const { base, forwarded } = await setup(t, {
    directory: undefined,
    frontendOrigins: undefined
  });
  const get = await fetch(base + discovery);
  assert.equal(get.status, 404);
  checkHeaders(get);
  const blocked = await post(base, frontend);
  assert.equal(blocked.status, 403);
  checkHeaders(blocked);
  const response = await post(base);
  assert.equal(response.status, 200);
  checkHeaders(response);
  assert.equal(await response.text(), 'reply');
  assert.equal(forwarded.length, 1);
});

test('onion mode disables CORS and public discovery', async t => {
  const { base, forwarded } = await setup(t, { onionOnly: true });
  const get = await fetch(base + discovery);
  assert.equal(get.status, 404);
  checkHeaders(get);
  for (const origin of [frontend, peer, loopback]) {
    for (const response of [
      await post(base, origin),
      await options(base, '/ohttp', origin, 'POST', 'content-type'),
      await fetch(base + discovery, { headers: { Origin: origin } }),
      await options(base, discovery, origin, 'GET')
    ]) {
      assert.equal(response.status, 403);
      checkHeaders(response);
    }
  }
  assert.equal(forwarded.length, 0);
  for (const origin of [base, undefined]) {
    const response = await post(base, origin);
    assert.equal(response.status, 200);
    checkHeaders(response);
    assert.equal(await response.text(), 'reply');
  }
  assert.equal(forwarded.length, 2);
});

test('expired directories fail closed without forwarding', async t => {
  const { base, forwarded } = await setup(t, {
    directory: { ...directory, expires: Date.now() - 1 }
  });
  for (const response of [
    await fetch(base + discovery),
    await fetch(base + discovery, { headers: { Origin: frontend } }),
    await post(base, frontend),
    await post(base)
  ]) {
    assert.equal(response.status, 503);
    assert.equal(await response.text(), '');
    assert.match(response.headers.get('cache-control'), /no-store/);
  }
  assert.equal(forwarded.length, 0);
});

test('allowed origins retain OHTTP validation and rate limits', async t => {
  const { base, forwarded } = await setup(t, { cooldownMs: 60000 });
  const invalid = await post(base, frontend, { 'Content-Type': 'text/plain' });
  assert.equal(invalid.status, 415);
  checkHeaders(invalid, frontend);
  const encoded = await post(base, frontend, { 'Content-Encoding': 'gzip' });
  assert.equal(encoded.status, 415);
  checkHeaders(encoded, frontend);
  const short = await fetch(base + '/ohttp', {
    method: 'POST',
    headers: { Origin: frontend, 'Content-Type': 'message/ohttp-req' },
    body: 'x'
  });
  assert.equal(short.status, 400);
  checkHeaders(short, frontend);
  const first = await post(base, frontend);
  assert.equal(first.status, 200);
  checkHeaders(first, frontend);
  assert.equal(await first.text(), 'reply');
  const limited = await post(base, peer);
  assert.equal(limited.status, 429);
  checkHeaders(limited, peer);
  assert.equal(forwarded.length, 1);
});
