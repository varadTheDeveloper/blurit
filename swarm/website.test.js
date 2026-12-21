import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { caddyfile, outside, parseDomain, savedWebsite, testConfig } from './website.js';

test('a domain is accepted the way people type it, and nothing else is', () => {
  for (const text of ['board.example.net', 'https://Board.Example.net/', ' http://board.example.net '])
    assert.equal(parseDomain(text), 'board.example.net');
  assert.equal(parseDomain('münchen.de'), 'xn--mnchen-3ya.de');
  for (const text of ['', undefined, 'localhost', '1.2.3.4', 'a b.net', 'board.net/x', 'board.net:8080', 'x@board.net',
    'board.net {', 'board.net\nrespond', 'a'.repeat(56) + '.onion', '[::1]']) assert.throws(() => parseDomain(text), /not a domain/);
});

test('the web server setup keeps visitor addresses out of its log', () => {
  const text = caddyfile('board.example.net', 8801);
  assert.match(text, /log default \{\s+include tls\s+\}/);
  assert.match(text, /^board\.example\.net \{/m);
  assert.match(text, /reverse_proxy 127\.0\.0\.1:8801/);
  const { logging, apps } = JSON.parse(testConfig('word'));
  assert.equal(logging.logs.default.writer.output, 'discard');
  assert.deepEqual(apps.http.servers.test.listen, [':80', ':443']);
});

test('the outside check reports what a stranger would get', async t => {
  let mode = 'ok';
  const users = [];
  const proxy = net.createServer(socket => {
    let step = 0;
    socket.on('error', () => {});
    socket.on('data', data => {
      if (step === 0) { step = 1; socket.write(Uint8Array.of(5, 2)); }
      else if (step === 1) { step = 2; users.push(data.subarray(2, 18).toString()); socket.write(Uint8Array.of(1, 0)); }
      else if (step === 2) {
        step = 3;
        const broken = mode === 'closed' || (mode === 'one bad exit' && users.length === 1);
        socket.write(Uint8Array.of(5, broken ? 5 : 0, 0, 1, 0, 0, 0, 0, 0, 0));
      } else socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nthe token');
    });
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const ask = () => { users.length = 0; return outside({ host: '127.0.0.1', port: proxy.address().port }, 'board.example.net', 80); };
  assert.match(await ask(), /the token$/);
  mode = 'one bad exit';
  assert.match(await ask(), /the token$/);
  assert.equal(new Set(users).size, 2);
  mode = 'closed';
  assert.equal(await ask(), null);
  assert.equal(users.length, 4);
});

test('a node opens the website that was saved for it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blurit-web-'));
  assert.equal(savedWebsite(dir), null);
  writeFileSync(join(dir, 'website'), 'nonsense');
  assert.equal(savedWebsite(dir), null);
  writeFileSync(join(dir, 'website'), 'https://board.example.net\n');
  assert.equal(savedWebsite(dir), 'https://board.example.net');

  // The node needs two ports next to each other. Other tests take ports that the
  // system picks, so stay below those.
  const listen = p => new Promise(resolve => {
    const s = net.createServer().once('error', () => resolve(null)).listen(p, '127.0.0.1', () => resolve(s));
  });
  let port;
  while (!port) {
    const p = 20_000 + Math.floor(Math.random() * 10_000);
    const [one, two] = [await listen(p), await listen(p + 1)];
    if (one && two) port = p;
    await Promise.all([one, two].map(s => s && new Promise(resolve => s.close(resolve))));
  }
  const child = spawn(process.execPath, [fileURLToPath(new URL('blurit.js', import.meta.url)),
    '--no-tor', '--no-default-seeds', '--data', dir, '--port', String(port)], { stdio: ['ignore', 'ignore', 'pipe'] });
  let problem = '';
  child.stderr.on('data', chunk => { problem += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const gone = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await gone;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const ask = (p, host) => new Promise(resolve => http.get({ host: '127.0.0.1', port: p, agent: false, headers: { Host: host } },
    res => { res.resume(); resolve(res.statusCode); }).on('error', () => resolve(0)));
  const end = Date.now() + 20_000;
  while (await ask(port + 1, 'board.example.net') !== 200) {
    assert.ok(Date.now() < end && child.exitCode === null, 'the website door opens. ' + problem);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(await ask(port + 1, 'other.example.net'), 403);
});
