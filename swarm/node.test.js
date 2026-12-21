// Runs real nodes that talk over real loopback connections.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import netModule from 'node:net';
import { createPost, createRemoval, publicKey, randomBytes, sign } from './core.js';
import { CELL, seal } from './cell.js';
import { chooseRoute, withDelays } from './route.js';
import { createNode, network as subnet } from './node.js';
import { createRequest } from './net.js';
import { openStore } from './store.js';
import { loadPage, portable } from './page.js';

const net = 'test';
const bits = 1;
const times = { cover: 150, hop: 20, release: 40, sync: 60, refresh: 60_000, discover: 250, rotate: 600_000, sweep: 60_000 };

const inner = createRequest({ local: true });

async function until(fn, message, limit = 15_000) {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('Timed out: ' + message);
}

async function launch(t, { seeds = [], open = true, request, ...extra } = {}) {
  let node;
  const server = http.createServer((req, res) => node.handler(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const store = openStore({ bits });
  node = createNode({
    net, bits, secret: randomBytes(32), store, seeds, times, local: true,
    request: request ?? createRequest({ local: true }), url: open ? url : null, ...extra
  });
  let running = true;
  const stop = async () => {
    if (!running) return;
    running = false;
    node.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  };
  t.after(stop);
  return { node, store, url, stop, keys: () => store.log(0, Date.now()).items };
}

async function network(t, size, options) {
  const first = await launch(t, options);
  const rest = await Promise.all(Array.from({ length: size - 1 }, () => launch(t, { ...options, seeds: [first.url] })));
  const all = [first, ...rest];
  await Promise.all(all.map(n => n.node.start()));
  await until(() => all.every(n => n.node.nodes().length === size - 1), 'every node finds every other');
  return all;
}

async function visit(entry, payload) {
  const { nodes } = await (await fetch(entry.url + '/v5/nodes')).json();
  const route = chooseRoute(nodes, { entry: entry.node.id });
  const response = await fetch(entry.url + '/v5/cell', {
    method: 'POST', body: seal(withDelays(route, 20), payload), headers: { 'Content-Type': 'application/octet-stream' }
  });
  assert.equal(response.status, 204);
  return route;
}

test('nodes discover each other and a post outlives the nodes that carried it', async t => {
  const all = await network(t, 6);
  const { record, receipt } = await createPost({ net, bits, text: 'nobody owns this' });
  const route = await visit(all[1], record);
  assert.equal(route.length, 3);
  await until(() => all.every(n => n.keys().some(r => r.key === record.key)), 'the post reaches every node');

  // Stop every node that touched it, including the original seed.
  const gone = new Set([...route.map(r => r.id), all[0].node.id]);
  await Promise.all(all.filter(n => gone.has(n.node.id)).map(n => n.stop()));
  const left = all.filter(n => !gone.has(n.node.id));
  assert.ok(left.length >= 2);
  assert.ok(left.every(n => n.keys().some(r => r.text === 'nobody owns this')));

  // A new node joins through a survivor and receives it.
  const late = await launch(t, { seeds: [left[0].url] });
  await late.node.start();
  await until(() => late.keys().some(r => r.key === record.key), 'a new node catches up');

  // The author deletes it, although the nodes that published it are gone.
  late.node.accept(createRemoval(receipt, net));
  await until(() => [...left, late].every(n => n.keys().some(r => r.key === record.key && r.gone)), 'the deletion spreads');
  assert.ok([...left, late].every(n => !JSON.stringify(n.keys()).includes('nobody owns this')));
});

test('a home node without a public address can post', async t => {
  const all = await network(t, 3);
  const home = await launch(t, { open: false, seeds: [all[0].url] });
  await home.node.start();
  assert.equal(home.node.descriptor(), null);
  await until(() => home.node.nodes().length === 3, 'the home node finds the network');
  const { record } = await createPost({ net, bits, text: 'from home' });
  home.node.submit(record);
  await until(() => all.every(n => n.keys().some(r => r.key === record.key)), 'the post leaves through the mix');
  assert.ok(all.every(n => !n.node.nodes().some(d => d.id === home.node.id)));
});

test('every cell on the wire has one size and traffic flows without users', async t => {
  const sizes = new Set();
  const request = (base, path, options) => {
    if (path === '/v5/cell') sizes.add(options.body.length);
    return inner(base, path, options);
  };
  const all = await network(t, 4, { request });
  await until(() => all.every(n => n.node.stats.forwarded > 2 && n.node.stats.cells > 4), 'cover traffic');
  await visit(all[0], (await createPost({ net, bits, text: 'hi' })).record);
  await until(() => all[3].keys().length === 1, 'a post');
  assert.deepEqual([...sizes], [CELL]);
});

test('dead addresses cannot crowd out living nodes', async t => {
  let saved = [];
  const known = Array.from({ length: 200 }, (_, i) => ({ url: `http://127.0.0.1:${i + 1}`, since: i, seen: i }));
  const b = await launch(t);
  const a = await launch(t, { known, seeds: [b.url], remember: list => { saved = list; },
    request: (base, ...rest) => base === b.url ? inner(base, ...rest) : Promise.reject(new Error('dead')) });
  await a.node.discover();
  assert.equal(saved[0].url, b.url);
  assert.equal(saved.length, 51);
  assert.equal(saved[1].seen, 199, 'the most recently seen are kept');
});

test('a record is checked once, however many peers repeat it', async t => {
  const a = await launch(t);
  const { record, receipt } = await createPost({ net, bits, text: 'again' });
  assert.equal(a.store.settled(record), false);
  assert.equal(a.node.accept(record), true);
  assert.equal(a.store.settled(record), true);
  assert.equal(a.store.settled({ ...record, text: 'changed' }), false, 'a different body is never trusted');
  const gone = createRemoval(receipt, net);
  assert.equal(a.store.settled(gone), false);
  assert.equal(a.node.accept(gone), true);
  assert.equal(a.store.settled(record), true);
  for (const junk of [null, 5, {}, { key: 5 }]) assert.equal(a.store.settled(junk), false);
});

test('a replayed cell is ignored', async t => {
  const a = await launch(t);
  await a.node.start();
  const { nodes } = await (await fetch(a.url + '/v5/nodes')).json();
  const cell = seal(withDelays(nodes, 1), (await createPost({ net, bits, text: 'once' })).record);
  const before = a.node.stats.delivered;
  for (let i = 0; i < 4; i++) await fetch(a.url + '/v5/cell', { method: 'POST', body: cell });
  await until(() => a.keys().length === 1, 'delivery');
  assert.equal(a.node.stats.delivered, before + 1);
});

test('a hostile peer cannot forge, alter or revive records', async t => {
  const good = await createPost({ net, bits, text: 'real' });
  const dead = await createPost({ net, bits, text: 'deleted' });
  const items = [
    { ...good.record, text: 'changed' }, { ...good.record, key: dead.record.key }, null, 5, {}, dead.record, good.record
  ];
  const a = await launch(t);
  let evil;
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/v5/log')) res.end(JSON.stringify({ v: 5, epoch: 'a'.repeat(24), next: 7, more: false, floor: 1, items }));
    else evil.handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { evil.stop(); server.closeAllConnections(); server.close(); });
  evil = createNode({
    net, bits, secret: randomBytes(32), store: openStore({ bits }), seeds: [a.url], times, local: true,
    request: createRequest({ local: true }), url: 'http://127.0.0.1:' + server.address().port
  });
  a.node.accept(createRemoval(dead.receipt, net));
  await Promise.all([a.node.start(), evil.start()]);
  await until(() => a.keys().some(r => r.key === good.record.key), 'the valid record');
  assert.deepEqual(a.keys().filter(r => r.text).map(r => r.text), ['real']);
  assert.ok(a.keys().some(r => r.key === dead.record.key && r.gone));
});

test('an announced address must answer with the same identity', async t => {
  const a = await launch(t);
  const b = await launch(t);
  await a.node.start();
  const stolen = createNode({
    net, bits, secret: randomBytes(32), store: openStore({ bits }), times, local: true, url: b.url,
    request: createRequest({ local: true })
  });
  const response = await fetch(a.url + '/v5/nodes', { method: 'POST', body: JSON.stringify(stolen.descriptor()) });
  assert.equal(response.status, 202);
  await fetch(a.url + '/v5/nodes', { method: 'POST', body: JSON.stringify(b.node.descriptor()) });
  await until(() => a.node.nodes().length === 1, 'the honest node');
  assert.equal(a.node.nodes()[0].id, b.node.id);
});

test('reports reach only the visited node, and hiding is local', async t => {
  const all = await network(t, 3);
  const { record } = await createPost({ net, bits, text: 'report me' });
  await visit(all[0], record);
  await until(() => all.every(n => n.keys().length === 1), 'the post');
  const { nodes } = await (await fetch(all[0].url + '/v5/nodes')).json();
  const route = chooseRoute(nodes, { entry: all[0].node.id, last: all[0].node.id });
  assert.equal(route.length, 3);
  await fetch(all[0].url + '/v5/cell', { method: 'POST', body: seal(withDelays(route, 5), { v: 5, report: record.key }) });
  await until(() => all[0].store.flagged().length === 1, 'the report');
  assert.equal(all[1].store.flagged().length, 0);
  all[0].store.hide(record.key);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(all[0].keys().length, 0);
  assert.equal(all[1].keys().length, 1);
});

test('mix keys rotate and old ones are destroyed', async t => {
  let now = Date.now();
  const a = await launch(t, { clock: () => now });
  const before = a.node.descriptor();
  const route = withDelays([before], 1);
  a.node.rotate();
  assert.notEqual(a.node.descriptor().mix, before.mix);
  assert.equal(a.node.keyCount(), 2);
  now += 3 * 3600_000;
  a.node.rotate();
  assert.equal(a.node.keyCount(), 2, 'the first key is gone');
  await fetch(a.url + '/v5/cell', { method: 'POST', body: seal(route, null) });
  assert.equal(a.node.stats.cells, 0);
  assert.equal(a.node.stats.rejected, 1);
});

test('visitors are limited, and other websites cannot use a home node', async t => {
  const a = await launch(t, { limits: { onionRate: 0.001, onionBurst: 10 } });
  let refused = 0;
  for (let i = 0; i < 20; i++) if ((await fetch(a.url + '/v5/node')).status === 429) refused++;
  assert.equal(refused, 10);

  const home = await launch(t, { local: false, open: false, assets: await loadPage() });
  const ask = headers => new Promise((resolve, reject) => http.get(home.url + '/v5/config', { headers }, res => {
    res.resume();
    res.on('end', () => resolve(res));
  }).on('error', reject));
  const own = await ask({});
  assert.equal(own.statusCode, 200);
  assert.equal(own.headers['access-control-allow-origin'], undefined);
  assert.equal((await ask({ Host: 'rebind.attacker.net' })).statusCode, 403);
  assert.equal((await ask({ Origin: 'https://attacker.net' })).statusCode, 403);
  const page = await fetch(home.url + '/');
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
});

test('only the website door believes a forwarded address', async t => {
  const onion = 'http://' + 'a'.repeat(56) + '.onion';
  const web = 'https://board.example.org';
  const { node } = await launch(t, { local: false, open: false, onion, web,
    limits: { readRate: 0, readBurst: 3, onionRate: 0, onionBurst: 3 } });
  const door = http.createServer(node.proxied);
  const plain = http.createServer(node.handler);
  for (const s of [door, plain]) {
    await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
    t.after(() => { s.closeAllConnections(); s.close(); });
  }
  const ask = (s, host, ip) => new Promise((resolve, reject) => http.get({
    host: '127.0.0.1', port: s.address().port, path: '/v5/config', agent: false,
    headers: { Host: host, ...(ip ? { 'X-Forwarded-For': ip } : {}) }
  }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject));
  const times = async (n, fn) => { const all = []; for (let i = 0; i < n; i++) all.push(await fn(i)); return all; };

  // Each website visitor has a separate allowance, and one cannot use up another's.
  assert.deepEqual(await times(4, () => ask(door, 'board.example.org', '8.8.8.8')), [200, 200, 200, 429]);
  assert.equal(await ask(door, 'board.example.org', '9.9.9.9'), 200);
  // Only the last address counts. Anything before it was written by the visitor.
  assert.equal(await ask(door, 'board.example.org', '1.2.3.4, 8.8.8.8'), 429);
  // One IPv6 network is one visitor.
  assert.deepEqual(await times(4, i => ask(door, 'board.example.org', `2001:db8:1:2::${i + 1}`)), [200, 200, 200, 429]);
  // Through Tor, invented addresses do not help, even with the website's name.
  assert.deepEqual(await times(4, i => ask(plain, i % 2 ? 'board.example.org' : onion.slice(7), `7.7.7.${i}`)), [200, 200, 200, 429]);
  assert.equal(await ask(door, 'other.example.org', '5.5.5.5'), 403);
});

test('IPv6 addresses are grouped by network', () => {
  assert.equal(subnet('8.8.8.8'), '8.8.8.8');
  assert.equal(subnet('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2::/64');
  assert.equal(subnet('2001:0DB8:0001:0002::9'), '2001:db8:1:2::/64');
  assert.equal(subnet('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(subnet('2001:db8::1%eth0'), '2001:db8:0:0::/64');
});

test('malformed requests never crash a node', async t => {
  const a = await launch(t);
  await a.node.start();
  const tries = [
    ['/v5/cell', { method: 'POST', body: 'short' }], ['/v5/cell', { method: 'POST', body: new Uint8Array(CELL) }],
    ['/v5/cell', { method: 'POST', body: randomBytes(CELL) }], ['/v5/nodes', { method: 'POST', body: '{"v":5}' }],
    ['/v5/nodes', { method: 'POST', body: 'null' }], ['/v5/nodes', { method: 'POST', body: 'x'.repeat(9000) }],
    ['/v5/log?after=-1', {}], ['/v5/log?after=abc', {}], ['/../../etc/passwd', {}], ['/v5/cell', { method: 'PUT' }]
  ];
  for (const [path, options] of tries) await fetch(a.url + path, options).catch(() => {});
  for (const cell of [randomBytes(CELL), new Uint8Array(CELL).fill(1)])
    await fetch(a.url + '/v5/cell', { method: 'POST', body: cell });
  const { port } = new URL(a.url);
  await new Promise(resolve => {
    const s = netModule.connect(port, '127.0.0.1', () => s.end('GET //[ HTTP/1.1\r\nHost: x\r\n\r\n'));
    s.on('close', resolve).on('error', resolve).resume();
  });
  assert.equal((await fetch(a.url + '/v5/node')).status, 200);
});

test('traffic through Tor uses SOCKS, one circuit per destination and no local DNS', async t => {
  const seen = [];
  const proxy = netModule.createServer(socket => {
    let step = 0;
    socket.on('error', () => {});
    socket.on('data', data => {
      if (step === 0) { step = 1; socket.write(Uint8Array.of(5, 2)); }
      else if (step === 1) { step = 2; seen.push({ user: data.subarray(2, 18).toString() }); socket.write(Uint8Array.of(1, 0)); }
      else if (step === 2) {
        step = 3;
        seen.at(-1).host = data.subarray(5, 5 + data[4]).toString();
        socket.write(Uint8Array.of(5, 0, 0, 1, 0, 0, 0, 0, 0, 0));
      } else socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok');
    });
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const request = createRequest({ proxy: { host: '127.0.0.1', port: proxy.address().port } });
  const onion = 'http://' + 'b'.repeat(56) + '.onion';
  const other = 'http://' + 'c'.repeat(56) + '.onion';
  for (const url of [onion, onion, other]) assert.equal((await request(url, '/v5/node')).toString(), 'ok');
  assert.equal(seen[0].host, 'b'.repeat(56) + '.onion');
  assert.equal(seen[0].user, seen[1].user);
  assert.notEqual(seen[0].user, seen[2].user);
});

test('after a failed Tor connection the next one uses a new circuit and fresh directions', async t => {
  const users = [];
  const refreshed = [];
  const proxy = netModule.createServer(socket => {
    let step = 0;
    socket.on('error', () => {});
    socket.on('data', data => {
      if (step === 0) { step = 1; socket.write(Uint8Array.of(5, 2)); }
      else if (step === 1) { step = 2; users.push(data.subarray(2, 18).toString()); socket.write(Uint8Array.of(1, 0)); }
      else if (step === 2) { step = 3; socket.write(Uint8Array.of(5, users.length === 1 ? 4 : 0, 0, 1, 0, 0, 0, 0, 0, 0)); }
      else socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok');
    });
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const request = createRequest({ proxy: { host: '127.0.0.1', port: proxy.address().port, refresh: host => refreshed.push(host) } });
  const host = 'd'.repeat(56) + '.onion';
  await assert.rejects(request('http://' + host, '/v5/node'), /Unreachable/);
  assert.deepEqual(refreshed, [host]);
  for (let i = 0; i < 2; i++) assert.equal((await request('http://' + host, '/v5/node')).toString(), 'ok');
  assert.notEqual(users[0], users[1]);
  assert.equal(users[1], users[2]);
  assert.equal(refreshed.length, 1);
});

test('the page is reproducible and the portable copy is sealed', async () => {
  const [a, b] = await Promise.all([loadPage(), loadPage()]);
  for (const path of a.keys()) assert.ok(a.get(path).body.equals(b.get(path).body), path);
  const html = portable(a, { entry: 'https://node.one.net', net, anchors: [publicKey(randomBytes(32))] });
  assert.ok(!html.includes('src="/app.js"') && !html.includes('href="/style.css"'));
  assert.match(html, /connect-src https:\/\/node\.one\.net;/);
});

test('a flood of slow cells cannot block other people', async t => {
  const a = await launch(t, { limits: { held: 8 } });
  const b = await launch(t, { seeds: [a.url], times: { ...times, cover: 600_000 } });
  await a.node.start();
  await b.node.start();
  const { nodes } = await (await fetch(a.url + '/v5/nodes')).json();
  const self = nodes.filter(n => n.id === a.node.id);
  const { record } = await createPost({ net, bits, text: 'still works' });
  const slow = payload => fetch(a.url + '/v5/cell', { method: 'POST',
    body: seal(self.map(n => ({ id: n.id, pub: n.mix, delay: 300_000 })), payload) });
  await slow(record);
  for (let i = 0; i < 60; i++) await slow({ v: 5, report: 'x' });
  await until(() => a.keys().some(r => r.key === record.key), 'the pushed-out post');
});

test('a node that nobody can reach yet joins soon after it becomes reachable', async t => {
  const a = await launch(t);
  await a.node.start();
  let open = false;
  const request = (...args) => open ? inner(...args) : Promise.reject(new Error('unreachable'));
  const b = await launch(t, { seeds: [a.url], request, times: { ...times, discover: 2000 } });
  await b.node.start();
  assert.equal(b.node.nodes().length, 0);
  open = true;
  await until(() => a.node.nodes().length === 1 && b.node.nodes().length === 1, 'the late join', 1500);
});

test('a restarted node rejoins although every seed is gone', async t => {
  const all = await network(t, 4);
  let saved = [];
  const before = await launch(t, { seeds: [all[0].url], remember: list => { saved = list; } });
  await before.node.start();
  await until(() => saved.length === 4, 'the node remembers others');
  await Promise.all([before.stop(), all[0].stop()]);
  const after = await launch(t, { seeds: [all[0].url], known: saved });
  await after.node.start();
  await until(() => after.node.nodes().length === 3, 'it finds the others again');
});

test('newcomers cannot push out the longest-known peers', async t => {
  let now = Date.now();
  const a = await launch(t, { clock: () => now });
  const early = await Promise.all([1, 2, 3].map(() => launch(t)));
  for (const n of early) await fetch(a.url + '/v5/nodes', { method: 'POST', body: JSON.stringify(n.node.descriptor()) });
  await until(() => a.node.nodes().length === 3, 'the early nodes');
  now += 60_000;
  const crowd = await Promise.all(Array.from({ length: 20 }, () => launch(t)));
  for (const n of crowd) await fetch(a.url + '/v5/nodes', { method: 'POST', body: JSON.stringify(n.node.descriptor()) });
  await until(() => a.node.nodes().length === 23, 'the crowd');
  for (let i = 0; i < 10; i++) {
    await a.node.discover();
    const ids = a.node.peers().map(p => p.id);
    assert.equal(ids.length, 8);
    for (const n of early) assert.ok(ids.includes(n.node.id));
  }
});

test('nodes that drop packets are found and no longer offered to visitors', async t => {
  const fast = { ...times, cover: 300, sync: 500, discover: 5000, sweep: 200, slack: 2000, hop: 10 };
  const all = [];
  const bad = new Set();
  for (let i = 0; i < 7; i++) {
    const n = await launch(t, { times: fast, seeds: all.length ? [all[0].url] : [], request: async (base, path, options) => {
      if (path === '/v5/cell' && bad.has(base)) return Buffer.alloc(0);   // accepted, then silently dropped
      return inner(base, path, options);
    } });
    all.push(n);
  }
  bad.add(all[5].url).add(all[6].url);
  await Promise.all(all.map(n => n.node.start()));
  const honest = all.slice(0, 5);
  await until(() => honest.every(n => n.node.nodes().length === 6), 'the network');
  await until(() => honest.every(n => {
    const urls = n.node.usable().map(d => d.url);
    return urls.length === 4 && !urls.some(u => bad.has(u));
  }), 'every honest node keeps exactly the honest nodes', 90_000);
  const { nodes } = await (await fetch(honest[0].url + '/v5/nodes')).json();
  assert.ok(nodes.length === 5 && !nodes.some(d => bad.has(d.url)), 'visitors see the same list');
});

test('a node that loses its connection does not blame the others', async t => {
  let offline = false;
  const request = (...args) => offline ? Promise.reject(new Error('offline')) : inner(...args);
  const fast = { ...times, cover: 40, sweep: 50, slack: 1000, hop: 5 };
  const a = await launch(t, { times: fast, request });
  const rest = await Promise.all([1, 2, 3].map(() => launch(t, { seeds: [a.url] })));
  await Promise.all([a, ...rest].map(n => n.node.start()));
  await until(() => a.node.nodes().length === 3 && a.node.stats.returned > 5, 'test packets return');
  offline = true;
  const before = a.node.stats.cells;
  await until(() => a.node.stats.cells > before + 40, 'many packets sent while offline');
  assert.equal(a.node.usable().length, a.node.nodes().length);
  // Only packets already under way when the connection broke may count.
  assert.ok(a.node.stats.lost < 5, String(a.node.stats.lost));
  // It forgot nobody for good, although it never had a seed.
  await until(() => a.node.nodes().length === 0, 'the peers look dead');
  offline = false;
  await until(() => a.node.nodes().length === 3, 'it finds them again');
});

test('packets a busy node refuses arrive later', async t => {
  const busy = await launch(t, { limits: { hopRate: 4, hopBurst: 1 }, times: { ...times, cover: 600_000 } });
  const a = await launch(t, { seeds: [busy.url], times: { ...times, cover: 600_000, retry: 400 } });
  await busy.node.start();
  await a.node.start();
  await until(() => a.node.nodes().length === 1 && busy.node.nodes().length === 1, 'the pair');
  const route = [a.node.descriptor(), busy.node.descriptor()];
  for (let i = 0; i < 4; i++)
    await fetch(a.url + '/v5/cell', { method: 'POST', body: seal(withDelays(route, 1), null) });
  await until(() => busy.node.stats.cover === 4, 'all four packets');
  assert.ok(busy.node.stats.refused > 0, 'some were refused first');
});

test('a node that closes says goodbye, and nobody else can say it for them', async t => {
  const all = await network(t, 4);
  const secret = randomBytes(32);
  const notes = [];
  const request = (base, path, options) => {
    if (path === '/v5/leave') notes.push(options.body);
    return inner(base, path, options);
  };
  const guest = await launch(t, { secret, request, seeds: [all[0].url] });
  await guest.node.start();
  const knows = n => n.node.nodes().some(d => d.id === guest.node.id);
  await until(() => all.every(knows), 'everyone knows the guest');
  const say = body => fetch(all[0].url + '/v5/leave', { method: 'POST', body });

  const { id, issued } = guest.node.descriptor();
  const forged = { v: 5, id, at: Math.max(Date.now(), issued), sig: sign(randomBytes(32), 'blurit/5/leave', net, id, Date.now()) };
  assert.equal((await say(JSON.stringify(forged))).status, 400);
  assert.ok(knows(all[0]), 'a forged goodbye changes nothing');

  // Even when so many nodes announce themselves that some are refused.
  while ((await fetch(all[1].url + '/v5/nodes', { method: 'POST', body: '{}' })).status !== 429);
  await guest.node.leave();
  assert.ok(!all.some(knows), 'everyone knows at once');
  const { nodes } = await (await fetch(all[1].url + '/v5/nodes')).json();
  assert.ok(!nodes.some(d => d.id === id), 'visitors are not sent there');
  await guest.stop();

  // The same node comes back, for example after an update.
  const back = await launch(t, { secret, seeds: [all[0].url] });
  await back.node.start();
  await until(() => all.every(knows), 'it is welcome again');
  await say(notes[0]);
  assert.ok(knows(all[0]), 'an old goodbye cannot be repeated');
});

test('a node that vanished without a word is soon no longer offered', async t => {
  // Copying is off here, so only passing packets can notice it.
  const calm = { ...times, cover: 100, retry: 50, sync: 600_000, discover: 600_000 };
  const all = [await launch(t, { times: calm })];
  for (let i = 0; i < 3; i++) all.push(await launch(t, { times: calm, seeds: [all[0].url] }));
  for (const n of all) await n.node.start();
  for (const n of all) await n.node.discover();
  const offers = (a, b) => a.node.usable().some(d => d.id === b.node.id);
  await until(() => all.every(a => all.every(b => a === b || offers(a, b))), 'everyone offers everyone');
  await all[3].stop();
  await until(() => all.slice(0, 3).every(n => !offers(n, all[3])), 'it is left out');
  assert.ok(offers(all[0], all[1]) && offers(all[0], all[2]), 'the others stay');
});

test('a full memory for repeated packets empties when the key is destroyed', async t => {
  let now = Date.now();
  const a = await launch(t, { clock: () => now, limits: { seen: 2 } });
  const send = () => fetch(a.url + '/v5/cell', { method: 'POST', body: seal(withDelays([a.node.descriptor()], 1), null) });
  a.node.rotate();
  for (let i = 0; i < 3; i++) await send();
  assert.equal(a.node.stats.cells, 2);
  a.node.rotate();
  now += 3 * 3600_000;
  a.node.rotate();
  await send();
  assert.equal(a.node.stats.cells, 3);
});
