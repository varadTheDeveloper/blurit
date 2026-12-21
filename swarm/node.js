// A Blurit node: keeps a copy of the board, mixes cells for others and serves
// the page. All nodes run the same code and none has special powers.
import http from 'node:http';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { WORK, check, encode, exact, publicKey, sign, verified, verifyRecord } from './core.js';
import { CELL, MAX_HOPS, cellTag, mixKeys, open } from './cell.js';
import {
  LIFETIME, addressType, chooseRoute, createDescriptor, createSender, pickOne,
  random, related, site, verifyDescriptor
} from './route.js';

const JSON_TYPE = 'application/json; charset=utf-8';
const MAX_NODES = 1000;
const MAX_HELD = 8192;
const PER_SITE = 3;

export const TIMES = {
  cover: 15_000,        // mean gap between this node's own cells
  hop: 15_000,          // mean wait at each hop
  release: 4000,        // how often new records become visible
  sync: 5000, refresh: 15 * 60_000, discover: 5 * 60_000, rotate: 2 * 3600_000, sweep: 60_000,
  retry: 5000,          // first wait before offering a refused packet again
  slack: 180_000        // extra time before a test packet counts as lost
};

function buckets(rate, burst, max = 20_000) {
  const all = new Map();
  return (key, now, cost = 1) => {
    let b = all.get(key);
    if (!b) {
      if (all.size >= max) {
        for (const [k, v] of all) if (v.tokens + (now - v.at) * rate / 1000 >= burst) all.delete(k);
        if (all.size >= max) return false;
      }
      all.set(key, b = { tokens: burst, at: now });
    }
    b.tokens = Math.min(burst, b.tokens + Math.max(0, now - b.at) * rate / 1000);
    b.at = now;
    if (b.tokens < cost) return false;
    b.tokens -= cost;
    return true;
  };
}

// One home or server usually holds a whole /64 of IPv6 addresses, so all of
// them share one allowance.
export function network(ip) {
  if (!isIPv6(ip)) return ip;
  const [head, tail] = new URL(`http://[${ip.split('%')[0]}]`).hostname.slice(1, -1).split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const all = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return all.slice(0, 4).join(':') + '::/64';
}

export function createNode({
  net, secret, store, request, url = null, family, seeds = [], known = [], remember = () => {}, assets = new Map(), onion = null,
  web = null, local = false, bits = WORK, clock = Date.now, times = {}, limits = {},
  config = {}, log = () => {}
}) {
  const T = { ...TIMES, ...times };
  const id = publicKey(secret);
  if (url) addressType(url, local);
  if (web) addressType(web, local);
  const salt = randomBytes(32);
  const nodes = new Map();         // id -> descriptor confirmed by calling it
  const since = new Map();         // id -> when this node first confirmed it
  const cursors = new Map();       // id -> { epoch, after }
  const failures = new Map();
  const away = new Map();          // id -> failed connections in a row
  const left = new Map();          // id -> when it said goodbye
  const timers = new Set();
  const loops = new Map();         // test packets still under way
  const scores = new Map();        // id -> { ok, bad }
  let returned = 0;                // when the last test packet came back
  const queued = new Map();        // announcements waiting for a call back
  let keys = [];
  let self = null;
  let active = [];
  const held = [];                 // cells waiting out their delay
  let stopped = true;
  const stats = { cells: 0, forwarded: 0, delivered: 0, cover: 0, rejected: 0, refused: 0, returned: 0, lost: 0 };

  const visitor = buckets(limits.cellRate ?? 1, limits.cellBurst ?? 40);
  const shared = buckets(limits.onionRate ?? 40, limits.onionBurst ?? 400);
  // Other nodes pass on many people's packets, so they need far more room than
  // one visitor. The total keeps a flood within about one processor core.
  const hops = buckets(limits.hopRate ?? 100, limits.hopBurst ?? 2000);
  const total = buckets(200, 2000);
  const reads = buckets(limits.readRate ?? 2, limits.readBurst ?? 120);
  const announcements = buckets(0.5, 30);
  const goodbyes = buckets(2, 100);   // apart, so that busy times cannot silence them
  const intake = buckets(limits.intakeRate ?? 2, limits.intakeBurst ?? 5000);

  function rotate() {
    const now = clock();
    // Old keys live just long enough for cells already under way. After that
    // recorded traffic cannot be opened, not even with this machine in hand.
    keys = [{ ...mixKeys(), retired: Infinity, seen: new Set() }, ...keys
      .map(k => k.retired === Infinity ? { ...k, retired: now + LIFETIME + 45 * 60_000 } : k)
      .filter(k => k.retired > now)];
    describe();
  }
  function describe() {
    const issued = clock();
    self = url && createDescriptor(secret, {
      net, id, url, family: family ?? 'op-' + createHash('sha256').update(id).digest('hex').slice(0, 24),
      issued, expires: issued + LIFETIME, mix: keys[0].pub
    });
  }
  // Without a public address this node can still take part as its own first hop.
  const entry = () => self ?? {
    id, url: 'http://127.0.0.1:1', family: family ?? 'this-computer', mix: keys[0].pub
  };
  const live = () => [...nodes.values()].filter(d => d.expires > clock());

  // Test packets. Half of this node's cover traffic travels in a circle back to
  // itself, through two nodes that cannot tell it from a visitor's post. Nodes
  // that lose such packets are no longer offered to visitors. Every node judges
  // for itself, so nobody can have another node banned from the network.
  const score = peer => {
    const s = scores.get(peer) ?? { ok: 0, bad: 0 };
    return (s.ok + 2) / (s.ok + s.bad + 2);
  };
  const reliable = peer => {
    const s = scores.get(peer);
    return !s || s.ok + s.bad < 4 || score(peer) >= 0.6;
  };
  // Prefer nodes that have passed tests, so a bad operator gains nothing by
  // coming back under a new name. Fall back while too few are proven.
  // A node that stopped answering is left out at once, not only after hours.
  const usable = () => {
    const good = live().filter(d => reliable(d.id) && (away.get(d.id) ?? 0) < 3);
    const proven = good.filter(d => { const s = scores.get(d.id); return s && s.ok + s.bad >= 4; });
    const distinct = [];
    for (const d of proven) if (distinct.length < 5 && !distinct.some(o => related(o, d))) distinct.push(d);
    return distinct.length === 5 ? proven : good.length ? good : live();
  };
  function rate(peer, ok, bad) {
    // Scores outlive the node, so leaving and returning does not erase them.
    if (!scores.has(peer) && scores.size >= 5000) scores.delete(scores.keys().next().value);
    const s = scores.get(peer) ?? { ok: 0, bad: 0 };
    s.ok += ok;
    s.bad += bad;
    // Old results fade, so a repaired node gets another chance.
    if (s.ok + s.bad > 40) { s.ok /= 2; s.bad /= 2; }
    scores.set(peer, s);
  }
  function mark(route) {
    if (route.length < 3 || route.at(-1).id !== id) return null;
    const token = encode(randomBytes(16));
    const now = clock();
    loops.set(token, { sent: now, via: route.slice(1, -1).map(h => h.id),
      until: now + route.reduce((sum, h) => sum + h.delay, 0) + T.slack });
    return { v: 5, loop: token };
  }
  function judge() {
    const now = clock();
    for (const [token, loop] of loops) {
      if (loop.until > now) continue;
      loops.delete(token);
      // If nothing sent later came back, this node may simply be offline.
      if (returned <= loop.sent) continue;
      stats.lost++;
      // Blame the less reliable stop more.
      const doubt = loop.via.map(peer => 1.05 - score(peer));
      const sum = doubt.reduce((a, b) => a + b, 0);
      loop.via.forEach((peer, i) => rate(peer, 0, doubt[i] / sum));
    }
  }

  function learn(d) {
    if (d.id === id || d.issued <= left.get(d.id)) return false;
    const old = nodes.get(d.id);
    if (old) {
      if (d.issued <= old.issued) return false;
    } else {
      if (nodes.size >= MAX_NODES) return false;
      let same = 0;
      for (const n of nodes.values()) if (site(n.url) === site(d.url) && ++same >= PER_SITE && !local) return false;
    }
    nodes.set(d.id, d);
    if (!since.has(d.id)) since.set(d.id, clock());
    return true;
  }
  const verify = d => verifyDescriptor(d, { net, now: clock(), local });
  const json = async (base, path, options) =>
    JSON.parse((await request(base, path, options)).toString('utf8'));

  // A node counts only after answering at its own address with its own key.
  async function call(base, expected) {
    const d = verify(await json(base, '/v5/node', { limit: 4096 }));
    check(d.url === base && (!expected || d.id === expected), 'Address does not match');
    learn(d);
    answered(d.id);
    return d;
  }

  function answered(peer) {
    failures.delete(peer);
    away.delete(peer);
  }

  // Refusing because it is busy is an answer too. Otherwise a flood could make
  // a node look closed.
  function silent(peer, error) {
    if (!error?.message?.startsWith('Unexpected response')) away.set(peer, (away.get(peer) ?? 0) + 1);
  }

  function forget(peer) {
    for (const map of [nodes, cursors, failures, away]) map.delete(peer);
  }

  // A node that closes tells the others, so nobody sends a post through it.
  // Whoever misses this notices after a few failed connections.
  async function leave(ms = 3000) {
    sender.stop();
    if (!self) return;
    const at = Math.max(clock(), self.issued);
    const note = Buffer.from(JSON.stringify({ v: 5, id, at, sig: sign(secret, 'blurit/5/leave', net, id, at) }));
    const first = new Map([...active, ...live()].map(d => [d.id, d]));
    let late;
    await Promise.race([
      Promise.allSettled([...first.values()].slice(0, 64).map(d => request(d.url, '/v5/leave', {
        body: note, timeout: ms, headers: { 'Content-Type': 'application/json' } }))),
      new Promise(resolve => { late = setTimeout(resolve, ms); })
    ]);
    clearTimeout(late);
  }
  function goodbye(note, now) {
    exact(note, ['v', 'id', 'at', 'sig']);
    check(note.v === 5 && Number.isSafeInteger(note.at) && Math.abs(now - note.at) < 600_000, 'Invalid goodbye');
    const d = nodes.get(note.id);
    // Replaying an old goodbye does nothing: a node that came back has a newer
    // descriptor.
    if (!d || note.at < d.issued) return;
    check(verified(note.id, note.sig, 'blurit/5/leave', net, note.id, note.at), 'Invalid signature');
    left.set(note.id, note.at);
    forget(note.id);
    choosePeers();
  }

  function fail(peer) {
    const n = (failures.get(peer) ?? 0) + 1;
    failures.set(peer, n);
    if (n >= 8) { forget(peer); since.delete(peer); }
  }

  function accept(record) {
    if (store.settled(record)) return false;
    const item = verifyRecord(record, { net, now: clock(), bits });
    return store.put(item);
  }

  async function pull(peer) {
    let cursor = cursors.get(peer.id) ?? { epoch: '', after: 0 };
    for (let page = 0; page < 50 && !stopped; page++) {
      const doc = await json(peer.url, `/v5/log?after=${cursor.after}&epoch=${cursor.epoch}`,
        { limit: 4 * 1024 * 1024 });
      check(doc.v === 5 && typeof doc.epoch === 'string' && /^[a-f0-9]{24}$/.test(doc.epoch) &&
        Array.isArray(doc.items) && doc.items.length <= 500 && Number.isSafeInteger(doc.next) &&
        doc.next >= 0 && typeof doc.more === 'boolean', 'Invalid log');
      let count = 0;
      let bad = 0;
      for (const record of doc.items) {
        let fresh = false;
        try { fresh = accept(record); } catch { stats.rejected++; check(++bad <= 100, 'Peer sends invalid records'); }
        if (fresh && !intake(peer.id, clock())) return;   // try this page again later
        // Signature checks are slow. Let other work run between them.
        if (++count % 4 === 0) await new Promise(setImmediate);
      }
      const moved = doc.epoch !== cursor.epoch || doc.next > cursor.after;
      cursor = { epoch: doc.epoch, after: doc.next };
      cursors.set(peer.id, cursor);
      if (!doc.more || !moved) break;
    }
  }

  // Always keep the three longest-known peers, which an attacker arriving later
  // cannot push out. Replace one of the others each round. Prefer peers that do
  // not share an operator.
  function choosePeers() {
    const now = live();
    active = active.map(p => nodes.get(p.id)).filter(p => p && p.expires > clock());
    const oldest = [];
    for (const n of now.toSorted((a, b) => since.get(a.id) - since.get(b.id)))
      if (oldest.length < 3 && !oldest.some(o => related(o, n))) oldest.push(n);
    const others = active.filter(p => !oldest.some(o => o.id === p.id)).slice(0, 8 - oldest.length);
    if (oldest.length + others.length >= 8) others.splice(Math.floor(random() * others.length), 1);
    active = [...oldest, ...others];
    while (active.length < 8) {
      const rest = now.filter(n => !active.some(a => a.id === n.id));
      if (!rest.length) break;
      const other = rest.filter(n => !active.some(a => related(a, n)));
      active.push(pickOne(other.length ? other : rest));
    }
  }

  async function announce(base) {
    if (self) await request(base, '/v5/nodes', {
      body: Buffer.from(JSON.stringify(self)), headers: { 'Content-Type': 'application/json' }
    });
  }

  async function discover() {
    // Seeds only help on the first day. After that any remembered node will do,
    // so no starting address can lock this node out.
    const missing = list => list.filter(s => s.url !== url && !live().some(n => n.url === s.url));
    const old = live().length < 8 ? missing(known).sort(() => random() - 0.5).slice(0, 8) : [];
    await Promise.allSettled([...missing(seeds.map(s => ({ url: s }))), ...old].map(async s => {
      const d = await call(s.url);
      if (s.since < since.get(d.id)) since.set(d.id, s.since);
    }));
    const source = live().length ? pickOne(live()) : null;
    if (source) {
      const list = await json(source.url, '/v5/nodes', { limit: 1024 * 1024 });
      check(Array.isArray(list.nodes) && list.nodes.length <= 256, 'Invalid node list');
      const fresh = [];
      for (const d of list.nodes) {
        try {
          // Signature checks are slow, so skip what is already known.
          const have = nodes.get(d?.id);
          if (d.id === id || (have ? have.issued >= d.issued : fresh.length >= 16)) continue;
          verify(d);
          if (have) learn(d);
          else fresh.push(d);
        } catch { /* skip */ }
      }
      await Promise.allSettled(fresh.map(d => call(d.url, d.id)));
    }
    choosePeers();
    if (live().length) {
      // Keep addresses that stopped answering too. After this node itself was
      // offline, they are the way back.
      const seen = clock();
      const now = live().map(n => ({ url: n.url, since: since.get(n.id), seen }))
        .sort((a, b) => a.since - b.since).slice(0, 150);
      const urls = new Set(live().map(n => n.url));
      const gone = known.filter(k => !urls.has(k.url))
        .sort((a, b) => (b.seen ?? 0) - (a.seen ?? 0)).slice(0, 50);
      known = [...now, ...gone];
      remember(known);
    }
    await Promise.allSettled(active.map(p => announce(p.url)));
  }

  async function refresh() {
    describe();
    for (const d of nodes.values()) if (d.expires <= clock()) fail(d.id);
    const list = [...nodes.values()];
    for (let i = 0; i < list.length; i += 8) await Promise.allSettled(list.slice(i, i + 8)
      .map(d => call(d.url, d.id).catch(() => fail(d.id))));
  }

  async function sync() {
    if (!active.length) choosePeers();
    await Promise.allSettled(active.map(p => pull(p).then(() => answered(p.id), error => { silent(p.id, error); fail(p.id); })));
  }

  const timer = (fn, ms) => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
    return t;
  };

  function receive(cell) {
    const tag = cellTag(cell);
    if (keys.some(k => k.seen.has(tag))) return;
    if (keys.reduce((n, k) => n + k.seen.size, 0) >= (limits.seen ?? 1_000_000)) return;
    // Each key remembers the packets it opened. When the key is destroyed they
    // can never be opened again, so the list goes with it.
    let layer;
    for (const key of keys) {
      try { layer = open(cell, [key]); } catch { continue; }
      key.seen.add(tag);
      break;
    }
    check(layer, 'Cannot open cell');
    stats.cells++;
    if (layer.type === 'drop') { stats.cover++; return; }
    // A flood of slow cells must not lock others out. When the pool is full, a
    // random cell leaves early instead of the new one being refused.
    if (held.length >= (limits.held ?? MAX_HELD)) release(held[Math.floor(random() * held.length)]);
    const item = { layer, slot: held.length };
    held.push(item);
    item.timer = timer(() => release(item), layer.delay);
  }

  function release(item) {
    clearTimeout(item.timer);
    timers.delete(item.timer);
    const last = held.pop();
    if (last !== item) { held[item.slot] = last; last.slot = item.slot; }
    const { layer } = item;
    if (layer.type === 'forward') void pass(layer.next, layer.cell);
    else try { deliver(layer.payload); } catch { stats.rejected++; }
  }

  function deliver(payload) {
    const kind = payload !== null && typeof payload === 'object' ? Object.keys(payload).join() : '';
    if (kind === 'v,loop') {
      const loop = loops.get(payload.loop);
      if (!loop) return;
      loops.delete(payload.loop);
      returned = clock();
      stats.returned++;
      for (const peer of loop.via) rate(peer, 1, 0);
      return;
    }
    if (kind === 'v,report') {
      check(payload.v === 5 && typeof payload.report === 'string');
      store.flag(payload.report);
    } else accept(payload);
    stats.delivered++;
  }

  async function pass(next, cell, tries = 0) {
    if (next === id) return receive(cell);
    // The packet names a key, never an address. Only confirmed nodes receive.
    const node = nodes.get(next);
    if (!node || node.expires <= clock()) return;
    const at = clock();
    const proof = sign(secret, 'blurit/5/hop', next, at, createHash('sha256').update(cell).digest('hex'));
    try {
      await request(node.url, '/v5/cell', { body: Buffer.from(cell), limit: 1024,
        headers: { 'Content-Type': 'application/octet-stream', ...(self ? { 'Blurit-Node': `${id}.${at}.${proof}` } : {}) } });
      stats.forwarded++;
      away.delete(next);
    } catch (error) {
      silent(next, error);
      // Busy or briefly offline. Waiting longer each time lets it recover. A
      // packet that did arrive is recognised there and not handled twice.
      if (tries < 3 && !stopped) timer(() => void pass(next, cell, tries + 1), T.retry * 3 ** tries * (0.5 + random()));
    }
  }

  // This node's own posts leave inside its constant cover traffic.
  const sender = createSender({
    mean: T.cover, hopMean: T.hop,
    route: item => {
      const circle = !item && self && live().length > 1 && random() < 0.5;
      return chooseRoute([entry(), ...(circle ? live() : usable())], {
        entry: id, length: MAX_HOPS, last: circle || item?.report ? id : undefined
      });
    },
    cover: mark,
    send: async cell => { receive(cell); }
  });

  // Only the HTTPS proxy's own door may say who a visitor is. Someone arriving
  // through Tor could otherwise invent addresses and get a fresh allowance each time.
  function from(req, proxied) {
    let ip = req.socket.remoteAddress ?? '';
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    if (proxied && (ip === '::1' || ip.startsWith('127.'))) {
      const forwarded = req.headers['x-forwarded-for']?.split(',').at(-1).trim();
      if (forwarded) ip = forwarded;
    }
    // Everyone arriving through Tor looks local, so they share one allowance.
    if (ip === '::1' || ip.startsWith('127.')) return null;
    return createHmac('sha256', salt).update(network(ip)).digest('base64url');
  }

  async function body(req, size) {
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      check(length <= size, 'Body too large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, length);
  }

  async function handle(req, res, proxied) {
    const who = from(req, proxied);
    const now = clock();
    const { pathname, searchParams } = new URL(req.url, 'http://node.invalid');
    const reply = (status, data, type = JSON_TYPE) => {
      res.writeHead(status, { 'Content-Type': type });
      res.end(typeof data === 'object' && !ArrayBuffer.isView(data) ? JSON.stringify(data) : data);
    };
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    // A page opened on this computer must come from this computer. Checking the
    // Host and Origin stops other websites from finding or using a home node.
    const host = req.headers.host ?? '';
    const home = !local && /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host);
    const known = home || local || [url, onion, web].some(u => u && new URL(u).host === host);
    if (!known || (home && req.headers.origin !== undefined && req.headers.origin !== 'http://' + host))
      return reply(403, { error: 'Forbidden' });
    if (pathname.startsWith('/v5/') && !home) {
      // Public data and no cookies: any copy of the page may use any node.
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.setHeader('Access-Control-Max-Age', '600');
        return reply(204, '');
      }
    }
    if (req.method === 'GET') {
      if (!(who ? reads(who, now) : shared('read', now))) return reply(429, { error: 'Slow down' });
      if (pathname === '/v5/node') return self ? reply(200, self) : reply(404, { error: 'No public address' });
      if (pathname === '/v5/nodes') {
        const list = usable().sort(() => random() - 0.5).slice(0, 255);
        return reply(200, { v: 5, entry: entry(), nodes: self ? [self, ...list] : list });
      }
      if (pathname === '/v5/log') {
        const after = Number(searchParams.get('after') ?? 0);
        check(Number.isSafeInteger(after) && after >= 0, 'Invalid position');
        const doc = store.log(searchParams.get('epoch') === store.epoch ? after : 0, now);
        if (who && doc.items.length) reads(who, now, Math.ceil(doc.items.length / 50));
        return reply(200, doc);
      }
      if (pathname === '/v5/config') return reply(200, {
        net, bits, anchors: [], ...config, local: home, onion, time: now
      });
      const asset = assets.get(pathname);
      if (!asset) return reply(404, { error: 'Not found' });
      res.setHeader('Content-Security-Policy',
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      if (onion && pathname === '/') res.setHeader('Onion-Location', onion + '/');
      // Posts disappear within 48 hours. Ask search engines not to keep them.
      res.setHeader('X-Robots-Tag', 'noarchive, nosnippet');
      return reply(200, asset.body, asset.type);
    }
    if (req.method !== 'POST') return reply(405, { error: 'Not allowed' });
    if (pathname === '/v5/cell') {
      if (Number(req.headers['content-length']) !== CELL) return reply(400, { error: 'Invalid size' });
      const cell = new Uint8Array(await body(req, CELL));
      check(cell.length === CELL, 'Invalid size');
      const [peer, at, proof] = (req.headers['blurit-node'] ?? '').split('.');
      const trusted = peer && nodes.has(peer) && Math.abs(now - Number(at)) < 600_000 &&
        verified(peer, proof, 'blurit/5/hop', id, Number(at), createHash('sha256').update(cell).digest('hex'));
      const allowed = trusted ? hops(peer, now) : who ? visitor(who, now) : shared('cell', now);
      if (!allowed || !total('all', now)) {
        stats.refused++;
        return reply(429, { error: 'Slow down' });
      }
      // Answer first. The reply must not reveal what was inside.
      reply(204, '');
      try { receive(cell); } catch { stats.rejected++; }
      return;
    }
    if (pathname === '/v5/nodes') {
      if (!announcements(who ?? 'tor', now)) return reply(429, { error: 'Slow down' });
      const d = verify(JSON.parse((await body(req, 4096)).toString('utf8')));
      if (d.id !== id && queued.size < 32 && !queued.has(d.id)) {
        queued.set(d.id, call(d.url, d.id)
          .then(() => { if (active.length < 8) choosePeers(); }, () => {})
          .finally(() => queued.delete(d.id)));
      }
      return reply(202, { ok: true });
    }
    if (pathname === '/v5/leave') {
      if (!goodbyes(who ?? 'tor', now)) return reply(429, { error: 'Slow down' });
      goodbye(JSON.parse((await body(req, 1024)).toString('utf8')), now);
      return reply(204, '');
    }
    return reply(404, { error: 'Not found' });
  }

  const handler = (req, res) => answer(req, res, false);
  const proxied = (req, res) => answer(req, res, true);
  function answer(req, res, behindProxy) {
    handle(req, res, behindProxy).catch(() => {
      if (!res.headersSent) res.writeHead(400, { 'Content-Type': JSON_TYPE }).end('{"error":"Invalid request"}');
      else res.destroy();
    });
  }

  function repeat(fn, ms) {
    const next = () => {
      if (stopped) return;
      timer(async () => {
        try { await fn(); } catch { log('A background task failed and will run again'); }
        next();
      }, (typeof ms === 'function' ? ms() : ms) * (0.5 + random()));
    };
    next();
  }

  rotate();
  return {
    id, handler, proxied, stats, sync, discover, refresh, rotate, accept,
    descriptor: () => self,
    nodes: live,
    usable,
    score,
    peers: () => active,
    keyCount: () => keys.length,
    leave,
    submit: (payload, extra) => sender.push(payload, extra),
    async start() {
      stopped = false;
      store.sweep(clock());
      repeat(() => store.release(), T.release);
      repeat(sync, T.sync);
      // A new onion address takes a while to become reachable, so a new node
      // introduces itself often at first.
      const started = clock();
      repeat(discover, () => clock() - started < 15 * 60_000 || !live().length ? T.discover / 10 : T.discover);
      repeat(refresh, T.refresh);
      repeat(rotate, T.rotate);
      repeat(() => {
        judge();
        const now = clock();
        store.sweep(now);
        for (const [peer, at] of left) if (at < now - LIFETIME - 600_000) left.delete(peer);
        if (since.size > 5 * MAX_NODES) for (const peer of since.keys()) if (!nodes.has(peer)) since.delete(peer);
        keys = keys.filter(k => k.retired > now);
      }, T.sweep);
      sender.start();
      await discover().catch(() => {});
      await sync();
    },
    stop() {
      stopped = true;
      sender.stop();
      for (const t of timers) clearTimeout(t);
      timers.clear();
    }
  };
}

export function listen(handler, port, host = '127.0.0.1') {
  const server = http.createServer({
    maxHeaderSize: 8192, headersTimeout: 10_000, requestTimeout: 20_000, keepAliveTimeout: 5000
  }, handler);
  server.maxConnections = 2000;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
