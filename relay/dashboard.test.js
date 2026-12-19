import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./dashboard.js', import.meta.url));
const peerBook = new URL('./peer-book.js', import.meta.url).href;

// Exercise the dashboard CLI independently of invitation signing fixtures.
const validator = `
export async function validateBook(book, now) {
  if (book.v !== 1 || !book.self || !Array.isArray(book.peers) ||
      !Number.isSafeInteger(now) || book.invalid) {
    throw new Error('PRIVATE_VALIDATION_ERROR');
  }
  return structuredClone(book);
}
`;

const preload = `
import { registerHooks } from 'node:module';
registerHooks({
  load(url, context, nextLoad) {
    if (url === ${JSON.stringify(peerBook)}) {
      return {
        format: 'module',
        source: ${JSON.stringify(validator)},
        shortCircuit: true
      };
    }
    return nextLoad(url, context);
  }
});
`;

const hook = `data:text/javascript;base64,${Buffer.from(preload).toString('base64')}`;

function invitation(key, overrides = {}) {
  const now = Date.now();
  return {
    v: 4,
    card: {
      v: 3,
      network: 'test-network',
      origin: key.repeat(43),
      url: 'http://127.0.0.1:18080',
      entry: 'PRIVATE_ENTRY',
      config: 'PRIVATE_CONFIG',
      sig: 'PRIVATE_CARD_SIGNATURE'
    },
    revision: 1,
    issued: now - 86400000,
    expires: now + 86400000,
    share: false,
    status: 'active',
    previous: null,
    rotation: null,
    sig: `PRIVATE_SIGNATURE_${key}`,
    ...overrides
  };
}

function fixture() {
  const row = (key, mode, overrides = {}) => ({
    invite: invitation(key),
    mode,
    source: 'PRIVATE_SOURCE',
    checked: 0,
    ok: false,
    ...overrides
  });

  return {
    v: 1,
    network: 'test-network',
    local: true,
    self: invitation('A', { share: true }),
    peers: [
      row('B', 'candidate'),
      row('C', 'follow', { checked: Date.now(), ok: true }),
      row('D', 'block'),
      row('E', 'mute', { checked: Date.now(), ok: false }),
      row('F', 'ignore'),
      row('G', 'revoked', {
        invite: invitation('G', { status: 'revoked' })
      }),
      row('H', 'candidate', {
        invite: invitation('H', { expires: Date.now() - 1000 })
      })
    ]
  };
}

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'blurit dashboard & private-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function launch(t, args, mock = true) {
  const child = spawn(process.execPath, [
    ...(mock ? ['--import', hook] : []),
    script,
    ...args
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const closed = once(child, 'close');

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });

  return {
    child,
    closed,
    stdout: () => stdout,
    stderr: () => stderr
  };
}

async function start(t, book = fixture()) {
  const dir = await directory(t);
  const filename = join(dir, 'peers.json');
  await writeFile(filename, JSON.stringify(book));
  const proc = launch(t, [dir]);

  const address = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Dashboard startup timed out.'));
    }, 10000);

    function finish() {
      const line = proc.stdout().split(/\r?\n/)[0];
      if (!proc.stdout().includes('\n')) return;
      clearTimeout(timer);
      proc.child.stdout.off('data', finish);
      resolve(line);
    }

    proc.child.stdout.on('data', finish);
    proc.closed.then(() => {
      clearTimeout(timer);
      reject(new Error(`Dashboard exited early. ${proc.stderr()}`));
    }, reject);
    finish();
  });

  assert.match(address, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/[A-Za-z0-9_-]{43}$/);
  const url = new URL(address);
  assert.ok(Number(url.port) <= 65535);
  return { dir, filename, proc, url };
}

function fetchLocal(url, { path = url.pathname, method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1',
      port: Number(url.port),
      agent: false,
      path,
      method,
      headers
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body
      }));
      res.on('error', reject);
    });
    req.setTimeout(5000, () => req.destroy(new Error('Request timed out.')));
    req.on('error', reject);
    req.end();
  });
}

test('CLI serves a private read-only peer overview', async t => {
  const book = fixture();
  const { url, filename, dir, proc } = await start(t, book);
  const before = await readFile(filename, 'utf8');
  const { status, headers, body } = await fetchLocal(url);

  assert.equal(status, 200);
  assert.match(headers['content-type'], /^text\/html; charset=utf-8$/);
  assert.match(headers['cache-control'], /no-store/);
  assert.equal(headers['referrer-policy'], 'no-referrer');
  assert.equal(headers['x-dns-prefetch-control'], 'off');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['x-frame-options'], 'DENY');

  const csp = headers['content-security-policy'];
  for (const directive of [
    'default-src', 'script-src', 'connect-src', 'base-uri',
    'form-action', 'frame-ancestors', 'object-src'
  ]) {
    assert.ok(csp.includes(`${directive} 'none'`));
  }

  const style = body.match(/<style>([\s\S]*?)<\/style>/)[1];
  const hash = createHash('sha256').update(style).digest('base64');
  assert.ok(csp.includes(`style-src 'sha256-${hash}'`));
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.doesNotMatch(body, /<(?:script|form|iframe|img|link|a|button)\b|\b(?:src|href)=|@import|url\s*\(/i);
  assert.match(body, /overflow-wrap:anywhere/);
  assert.match(body, /width=device-width/);
  assert.match(body, /#ff6600/i);
  assert.match(body, /Verdana/);
  assert.match(body, /test-network/);
  assert.match(body, /local loopback/);
  assert.match(body, /Candidates \(2\)/);
  assert.match(body, /1 actively followed/);
  assert.match(body, /opted in/);
  assert.match(body, /expired/);
  assert.match(body, /revoked/);
  assert.match(body, /unknown/);
  assert.match(body, /failed/);
  assert.match(body, />ok</);
  assert.match(body, /node blurit\.js poll DIR/);

  const fingerprint = createHash('sha256').update(book.self.sig).digest('hex');
  assert.ok(body.includes(fingerprint));

  for (const secret of [
    'PRIVATE_', dir, url.pathname.slice(1), 'peers.json'
  ]) {
    assert.ok(!body.includes(secret));
  }

  assert.equal(proc.stderr(), '');
  assert.equal(await readFile(filename, 'utf8'), before);
});

test('commands respect blocks, expiration and current modes', async t => {
  const { url } = await start(t);
  const { body } = await fetchLocal(url);

  const commands = key => [...body.matchAll(
    new RegExp(`node blurit\\.js ([a-z]+) DIR ${key.repeat(43)}<`, 'g')
  )].map(match => match[1]);

  assert.deepEqual(commands('A'), []);
  assert.deepEqual(commands('B'), ['follow', 'mute', 'ignore', 'block']);
  assert.deepEqual(commands('C'), ['unfollow', 'mute', 'ignore', 'block']);
  assert.deepEqual(commands('D'), ['unblock']);
  assert.deepEqual(commands('E'), ['follow', 'ignore', 'block']);
  assert.deepEqual(commands('F'), ['follow', 'mute', 'block']);
  assert.deepEqual(commands('G'), ['block']);
  assert.deepEqual(commands('H'), ['mute', 'ignore', 'block']);
});

test('exact capability, Host and read-only method are required', async t => {
  const { url, filename } = await start(t);
  const before = await readFile(filename, 'utf8');

  for (const options of [
    { path: '/' },
    { path: '/favicon.ico' },
    { path: '/peers.json' },
    { path: `${url.pathname}/` },
    { path: `${url.pathname}?x=1` },
    { path: `${url.pathname}x` },
    { path: url.href },
    { headers: { Host: 'localhost' } },
    { headers: { Host: '127.0.0.1' } },
    { headers: { Host: `example.invalid:${url.port}` } },
    { headers: { Host: `127.0.0.1:${Number(url.port) + 1}` } },
    { headers: { 'Sec-Fetch-Site': 'cross-site' } },
    { method: 'POST' },
    { method: 'PUT' },
    { method: 'PATCH' },
    { method: 'DELETE' },
    { method: 'HEAD' },
    { method: 'OPTIONS' }
  ]) {
    const result = await fetchLocal(url, options);
    assert.equal(result.status, 404);
    assert.doesNotMatch(result.body, /test-network|PRIVATE_|blurit/i);
    assert.match(result.headers['cache-control'], /no-store/);
    assert.equal(result.headers['referrer-policy'], 'no-referrer');
  }

  assert.equal((await fetchLocal(url, {
    headers: { 'Sec-Fetch-Site': 'none' }
  })).status, 200);
  assert.equal(await readFile(filename, 'utf8'), before);
});

test('separate launches receive independent capabilities', async t => {
  const first = await start(t);
  const second = await start(t);
  assert.notEqual(first.url.pathname, second.url.pathname);
  assert.equal((await fetchLocal(first.url, {
    path: second.url.pathname
  })).status, 404);
});

test('reload validates fresh state and fails closed without leaking errors', async t => {
  const { url, filename, proc } = await start(t);

  for (const data of [
    '{broken PRIVATE_JSON',
    JSON.stringify({ ...fixture(), invalid: true })
  ]) {
    await writeFile(filename, data);
    const result = await fetchLocal(url);
    assert.equal(result.status, 503);
    assert.equal(result.body, 'Peer book unavailable or invalid.');
    assert.match(result.headers['cache-control'], /no-store/);
    assert.doesNotMatch(result.body, /PRIVATE_|test-network/);
  }

  const book = fixture();
  book.peers = [];
  book.local = false;
  await writeFile(filename, JSON.stringify(book));
  const result = await fetchLocal(url);
  assert.equal(result.status, 200);
  assert.match(result.body, /No candidates/);
  assert.match(result.body, /No other peers/);
  assert.match(result.body, /public HTTPS/);
  assert.equal(proc.stderr(), '');
});

test('untrusted text is escaped and unsafe origins never enter commands', async t => {
  const book = fixture();
  book.network = '<script>alert("network")</script>&';
  book.self.card.url = '"><img src=x onerror=alert(1)>';
  book.peers[0].invite.card.origin = 'key;echo injected';
  book.peers[1].invite.card.origin = 'key\nsecond-command';
  book.peers[2].invite.card.origin = '$(command)';
  book.peers[3].invite.card.origin = '--option';
  book.peers[4].invite.card.origin = 'a'.repeat(257);
  book.peers[5].invite.card.url = '</h3><iframe src="bad">';

  const { url } = await start(t, book);
  const { body } = await fetchLocal(url);

  assert.match(body, /&lt;script&gt;alert\(&quot;network&quot;\)&lt;\/script&gt;&amp;/);
  assert.match(body, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(body, /<(?:script|img|iframe)\b/i);
  assert.match(body, /Command unavailable/);

  for (const [, command] of body.matchAll(/<code class="command">([^<]*)<\/code>/g)) {
    assert.match(command, /^node blurit\.js (?:poll DIR|(?:follow|unfollow|mute|ignore|block|unblock) DIR [A-Za-z0-9_][A-Za-z0-9_-]{0,255})$/);
    assert.doesNotMatch(command, /injected|second-command|--option/);
  }
});

test('CLI rejects missing arguments and invalid state using the real validator', async t => {
  const dir = await directory(t);

  for (const args of [[], [dir, 'extra'], [dir]]) {
    const proc = launch(t, args, false);
    const [code] = await proc.closed;
    assert.equal(code, 1);
    assert.equal(proc.stdout(), '');
    assert.doesNotMatch(proc.stderr(), /PRIVATE_|127\.0\.0\.1|node:internal/);
    assert.ok(!proc.stderr().includes(dir));
  }

  for (const data of [
    '{PRIVATE_INVALID_JSON',
    JSON.stringify({ v: 1, self: null, peers: [], secret: 'PRIVATE_DATA' })
  ]) {
    await writeFile(join(dir, 'peers.json'), data);
    const proc = launch(t, [dir], false);
    const [code] = await proc.closed;
    assert.equal(code, 1);
    assert.equal(proc.stdout(), '');
    assert.equal(proc.stderr().trim(), 'Unable to read or validate peers.json.');
  }
});
