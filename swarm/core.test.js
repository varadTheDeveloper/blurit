import test from 'node:test';
import assert from 'node:assert/strict';
import { BUCKET, TTL, clean, createPost, createRemoval, encode, parseReceipt, personal, publicKey, puzzle, randomBytes, signBytes, verifyBytes, verifyRecord } from './core.js';
import { ed25519, ED25519_TORSION_SUBGROUP } from '@noble/curves/ed25519.js';
import { ml_kem768_x25519 as kem } from '@noble/post-quantum/hybrid.js';
import { CELL, MAX_HOPS, PAYLOAD, cellTag, fast, mixKeys, open, seal } from './cell.js';
import { addressType, chooseRoute, createDescriptor, createSender, operators, verifyDescriptor, LIFETIME } from './route.js';
import { openStore } from './store.js';
import { createRequest, isPublic } from './net.js';

const net = 'test';
const bits = 1;
const now = 1_800_000_000_000;
const options = { net, now, bits };
const post = (text, extra) => createPost({ net, text, now, bits, ...extra });

function descriptor(url, extra = {}) {
  const secret = randomBytes(32);
  const id = publicKey(secret);
  return createDescriptor(secret, {
    net, id, url, family: 'f-' + Buffer.from(id).toString('hex').slice(0, 16).toLowerCase(),
    issued: now, expires: now + LIFETIME, mix: mixKeys().pub, ...extra
  });
}

test('a post verifies and any change breaks it', async () => {
  const { record } = await post('hello');
  assert.equal(verifyRecord(record, options).gone, false);
  const other = (await post('x')).record;
  for (const change of [
    { text: 'hello!' }, { at: record.at - BUCKET }, { salt: other.salt }, { key: other.key },
    { sig: other.sig }, { pow: record.pow + 1 }, { v: 4 }, { re: other.key }, { re: 'x' }, { re: record.key }, { extra: 1 }, { text: 'hello ' }
  ]) assert.throws(() => verifyRecord({ ...record, ...change }, options), undefined, JSON.stringify(change));
  assert.throws(() => verifyRecord(record, { ...options, net: 'other' }));
});

test('posts are unlinkable on their face and name no server', async () => {
  const [a, b] = [(await post('same text')).record, (await post('same text')).record];
  assert.deepEqual(Object.keys(a).sort(), ['at', 'key', 'pow', 're', 'salt', 'sig', 'text', 'v']);
  for (const field of ['key', 'salt', 'sig']) assert.notEqual(a[field], b[field]);
  assert.equal(a.at % BUCKET, 0);
});

test('posts expire and cannot come from the future', async () => {
  const { record } = await post('hello');
  assert.throws(() => verifyRecord(record, { ...options, now: record.at + TTL }));
  assert.ok(verifyRecord(record, { ...options, now: record.at + TTL - 1 }));
  assert.throws(() => verifyRecord(record, { ...options, now: record.at - BUCKET - 1 }));
});

test('only the one-time key can withdraw a post, and text does not leak', async () => {
  const a = await post('secret regret');
  const b = await post('another');
  const gone = createRemoval(a.receipt, net);
  assert.equal(verifyRecord(gone, options).gone, true);
  assert.ok(!JSON.stringify(gone).includes('regret'));
  assert.ok(!Object.hasOwn(gone, 'salt'));
  const forged = createRemoval(b.receipt, net);
  assert.throws(() => verifyRecord({ ...gone, gone: forged.gone }, options));
  assert.throws(() => verifyRecord({ ...forged, key: gone.key }, options));
  assert.throws(() => parseReceipt(a.receipt, 'other'));
});

test('cleaning removes hidden watermarks but keeps real scripts', () => {
  assert.equal(clean('a\u200bb\u2060c\ufeff\u{e0041}\u202ed'), 'abcd');
  assert.equal(clean('  hi\r\n\r\n\r\n\r\nthere\t!  '), 'hi\n\nthere !');
  for (const text of ['नमस्ते क्‍ष', 'می‌خواهم', '👩‍👩‍👧 ok', 'עברית'])
    assert.equal(clean(text), text.normalize('NFC'));
  assert.throws(() => clean('see https://example.com'));
  assert.throws(() => clean('\u200b'));
  assert.throws(() => clean('x'.repeat(501)));
  for (const text of ['a \n\u200b\n\n\n b', 'e\u0301', '\u00a0x\u00a0\n'])
    assert.equal(clean(clean(text)), clean(text));
});

test('the longest possible post fits in one cell', async () => {
  for (const unit of ['界', '"', '\\', 'a\n']) {
    const { record } = await post(unit.repeat(500 / unit.length).slice(0, 500));
    assert.ok(Buffer.byteLength(JSON.stringify(record)) <= PAYLOAD, unit);
  }
});

test('each hop opens one layer and sees one size', async () => {
  const hops = Array.from({ length: MAX_HOPS }, (_, i) => {
    const keys = mixKeys();
    return { keys, id: encode(randomBytes(32)), pub: keys.pub, delay: i * 100 };
  });
  const payload = (await post('through the mix')).record;
  for (let length = 1; length <= MAX_HOPS; length++) {
    for (const body of [payload, null]) {
      const route = hops.slice(0, length);
      let cell = seal(route, body);
      for (let i = 0; i < length; i++) {
        assert.equal(cell.length, CELL);
        for (const other of hops) if (other !== route[i]) assert.throws(() => open(cell, [other.keys]));
        const layer = open(cell, [mixKeys(), route[i].keys]);
        assert.equal(layer.delay, i * 100);
        if (i < length - 1) {
          assert.equal(layer.type, 'forward');
          assert.equal(layer.next, route[i + 1].id);
          assert.ok(!Buffer.from(layer.cell).includes('through the mix'));
          cell = layer.cell;
        } else if (body) assert.deepEqual(layer.payload, payload);
        else assert.equal(layer.type, 'drop');
      }
    }
  }
});

test('tampered cells fail and padding cannot disguise a replay', () => {
  const keys = mixKeys();
  const cell = seal([{ id: encode(randomBytes(32)), pub: keys.pub, delay: 0 }], null);
  const padded = cell.slice();
  padded[CELL - 1] ^= 1;
  assert.equal(cellTag(padded), cellTag(cell));
  for (const at of [0, 1, 500, 1120, 1121, 1500, 3000]) {
    const bad = cell.slice();
    bad[at] ^= 1;
    assert.throws(() => open(bad, [keys]), undefined, 'byte ' + at);
  }
});

test('descriptors are signed, short-lived and limited to safe addresses', () => {
  const d = descriptor('https://a.alpha.net');
  assert.ok(verifyDescriptor(d, { net, now }));
  assert.throws(() => verifyDescriptor({ ...d, url: 'https://b.alpha.net' }, { net, now }));
  assert.throws(() => verifyDescriptor({ ...d, family: 'x' }, { net, now }));
  assert.throws(() => verifyDescriptor(d, { net, now: now + LIFETIME }));
  assert.throws(() => verifyDescriptor(descriptor('https://a.net', { expires: now + LIFETIME + 1 }), { net, now }));
  for (const url of ['http://a.net', 'https://a.net/', 'https://a.net:444', 'https://127.0.0.1', 'https://localhost',
    'https://x.internal', 'http://127.0.0.1:80', 'https://u@a.net', 'https://a.onion', 'https://A.net', 'file:///etc/passwd'])
    assert.throws(() => addressType(url), undefined, url);
  assert.equal(addressType('http://' + 'a'.repeat(56) + '.onion'), 'onion');
});

test('routes never use two nodes of one operator', () => {
  const nodes = [
    descriptor('https://a.one.net', { family: 'one' }), descriptor('https://b.two.net', { family: 'one' }),
    descriptor('https://c.three.net'), descriptor('https://d.three.net'), descriptor('https://e.four.net'),
    descriptor('https://f.five.net')
  ];
  assert.equal(operators(nodes), 4);
  const ends = new Set();
  for (let i = 0; i < 300; i++) {
    const route = chooseRoute(nodes, { entry: nodes[0].id });
    assert.equal(route.length, 3);
    assert.equal(route[0], nodes[0]);
    assert.ok(!route.includes(nodes[1]));
    assert.equal(operators(route), 3);
    ends.add(route[2].id);
  }
  assert.equal(ends.size, 4);
  // Too few operators: use more servers of one owner, but still count one owner.
  const pair = chooseRoute(nodes.slice(0, 2), { entry: nodes[0].id });
  assert.equal(pair.length, 2);
  assert.equal(operators(pair), 1);
});

test('servers of one owner never stand at both ends around a stranger', () => {
  const own = ['a', 'b', 'c'].map(n => descriptor(`https://${n}.own${n}.net`, { family: 'own' }));
  const friend = descriptor('https://friend.net');
  const home = descriptor('https://home.net');
  // Related to the owner by family and to the friend by domain.
  const bridge = descriptor('https://two.friend.net', { family: 'own' });
  const shape = route => route.map(n => n.family === 'own' ? 'o' : n === friend ? 'f' : 'h').join('');
  const seen = new Set();
  for (let i = 0; i < 400; i++) {
    assert.equal(shape(chooseRoute(own, { entry: own[0].id })), 'ooo');
    seen.add(shape(chooseRoute([...own, friend], { entry: own[0].id })));
    seen.add(shape(chooseRoute([...own, friend], { entry: friend.id })));
    assert.equal(shape(chooseRoute([home, ...own], { entry: home.id, length: 4 })), 'hooo');
    assert.equal(shape(chooseRoute(own, { entry: own[0].id, length: 4, last: own[0].id })), 'oooo');
    const mixed = chooseRoute([own[0], own[1], friend, bridge], { entry: own[0].id });
    assert.equal(new Set(mixed.map(n => n.id)).size, mixed.length);
    if (mixed.includes(friend)) assert.ok(!mixed.includes(bridge));
  }
  assert.deepEqual([...seen].sort(), ['foo', 'oof']);
});

test('a pinned node breaks a route that a lying entry tries to fill', () => {
  const anchor = descriptor('https://honest.org');
  const nodes = [...Array.from({ length: 20 }, (_, i) => descriptor(`https://n.evil${i}.net`)), anchor];
  for (let i = 0; i < 100; i++)
    assert.ok(chooseRoute(nodes, { entry: nodes[0].id, anchors: [anchor.id] }).includes(anchor));
  const route = chooseRoute(nodes, { entry: nodes[0].id, last: nodes[0].id });
  assert.equal(route.length, 3);
  assert.equal(route.at(0), route.at(-1));
});

test('sending times do not react to a post', async () => {
  const run = async busy => {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const node = descriptor('https://a.one.net');
    const sizes = [];
    const gaps = [];
    const real = globalThis.setTimeout;
    const sender = createSender({ mean: 1000, hopMean: 1, rnd, route: () => [node], send: async c => { sizes.push(c.length); } });
    let pending;
    globalThis.setTimeout = (fn, ms) => { gaps.push(ms); pending = fn; return { unref() {} }; };
    try {
      sender.start();
      for (let i = 0; i < 12; i++) {
        if (busy && i === 5) sender.push({ v: 5, report: 'x' });
        const fire = pending;
        fire();
        await new Promise(setImmediate);
      }
    } finally { globalThis.setTimeout = real; sender.stop(); }
    return { sizes, gaps, left: sender.waiting };
  };
  const [idle, busy] = [await run(false), await run(true)];
  assert.deepEqual(idle, busy);
  assert.equal(idle.sizes.length, 12);
  assert.ok(idle.sizes.every(s => s === CELL));
});

test('stores converge whatever the order of arrival', async () => {
  const a = await post('one');
  const gone = createRemoval(a.receipt, net);
  const items = [a.record, gone].map(r => verifyRecord(r, options));
  const [x, y] = [openStore({ bits }), openStore({ bits })];
  items.forEach(i => x.put(i));
  items.toReversed().forEach(i => y.put(i));
  for (const s of [x, y]) {
    s.release();
    assert.deepEqual(s.log(0, now).items, [gone]);
    assert.equal(s.put(items[0]), false, 'a removed post cannot return');
    assert.equal(s.put(items[1]), false);
    s.close();
  }
});

test('the log hides arrival order, hidden posts and expired posts', async () => {
  const store = openStore({ bits });
  const items = await Promise.all(Array.from({ length: 8 }, async (_, i) => verifyRecord((await post('p' + i)).record, options)));
  items.forEach(i => store.put(i));
  assert.equal(store.log(0, now).items.length, 0);
  store.release();
  const keys = store.log(0, now).items.map(i => i.key);
  assert.deepEqual(keys, keys.toSorted());
  assert.ok(store.flag(keys[0]));
  assert.equal(store.flagged().length, 1);
  assert.ok(store.hide(keys[0]));
  assert.equal(store.put(items.find(i => i.key === keys[0])), false, 'a hidden post cannot return');
  assert.equal(store.log(0, now).items.length, 7);
  assert.deepEqual([store.size(), store.readable()], [8, 7]);
  const page = store.log(0, now, 3);
  assert.equal(page.more, true);
  assert.equal(store.log(page.next, now).items.length, 4);
  assert.equal(store.sweep(items[0].at + TTL), 8);
  assert.equal(store.size(), 0);
  store.close();
});

test('a hidden post stays hidden after a restart', async () => {
  const [bad, good] = await Promise.all(['bad', 'good'].map(async text => verifyRecord((await post(text)).record, options)));
  const before = openStore({ bits });
  before.put(bad);
  before.put(good);
  before.hide(bad.key);
  const hidden = before.hidden();
  assert.ok(!JSON.stringify(hidden).includes('bad'));
  before.close();
  const after = openStore({ bits, hidden });
  assert.equal(after.put(bad), false, 'a peer offers it again');
  assert.ok(after.put(good));
  after.release();
  assert.deepEqual(after.log(0, now).items.map(i => i.key), [good.key]);
  assert.equal(after.sweep(Math.max(bad.at, good.at) + TTL), 2, 'it is forgotten after it expired');
  after.close();
});

test('a full store prefers more work and stays bounded', async () => {
  const store = openStore({ capacity: 10 });
  const base = verifyRecord((await post('x')).record, options);
  const fake = (i, work) => ({ ...base, key: 'k' + i, work });
  for (let i = 0; i < 200; i++) store.put(fake(i, 6));
  assert.ok(store.size() <= 10);
  assert.ok(store.floor() > 6);
  for (let i = 200; i < 230; i++) assert.ok(store.put(fake(i, 12 + i - 200)));
  assert.equal(store.size(), 10);
  store.close();
});

test('outgoing requests refuse private and unexpected destinations', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.1.1', '172.20.0.1', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1'])
    assert.equal(isPublic(ip), false, ip);
  assert.equal(isPublic('1.1.1.1'), true);
  const request = createRequest();
  for (const url of ['http://127.0.0.1:80', 'https://localhost', 'https://metadata.google.internal', 'http://' + 'a'.repeat(56) + '.onion'])
    await assert.rejects(request(url, '/v5/node'), undefined, url);
});

test('the author is warned about details that identify them', () => {
  for (const text of ['mail me a.b@site.org', 'call +91 98765 43210', 'find @some_user', 'server 81.2.69.142', 'I live in Pune', 'my name is Sam'])
    assert.equal(personal(text).length, 1, text);
  for (const text of ['I feel better today', 'it was 2024-2026, 100% true', 'price 1,250.00', 'meet @ 5', 'version 2.5.1', 'नमस्ते'])
    assert.deepEqual(personal(text), [], text);
});

test('the puzzle gives one answer in Node and in browsers, and is enforced', async () => {
  const bytes = randomBytes(40);
  assert.deepEqual(Buffer.from(puzzle(bytes)), Buffer.from(puzzle(bytes, null)));
  const { record } = await post('cheap', { bits: 0 });
  assert.ok(verifyRecord(record, { ...options, bits: 0 }));
  assert.throws(() => verifyRecord(record, { ...options, bits: 20 }), /Not enough work/);
});

test('a reply is bound to the post it answers', async () => {
  const parent = (await post('question')).record;
  const { record, receipt } = await post('answer', { re: parent.key });
  assert.equal(verifyRecord(record, options).record.re, parent.key);
  assert.throws(() => verifyRecord({ ...record, re: '' }, options));
  assert.ok(!JSON.stringify(createRemoval(receipt, net)).includes(parent.key));
});

test('thousands of random changes are never accepted and never hang', async () => {
  const { record, receipt } = await post('fuzz');
  const gone = createRemoval(receipt, net);
  const node = descriptor('https://a.alpha.net');
  const junk = [null, undefined, 0, -1, 1.5, NaN, Infinity, 2 ** 60, '', 'x', 'A'.repeat(43), '\ud800', [], {}, true, 'x'.repeat(9000)];
  const any = list => list[Math.floor(Math.random() * list.length)];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  let tried = 0;
  for (let i = 0; i < 6000; i++) {
    const [base, verify] = any([[record, r => verifyRecord(r, options)], [gone, r => verifyRecord(r, options)],
      [node, d => verifyDescriptor(d, { net, now })]]);
    const copy = { ...base };
    const field = any(Object.keys(copy));
    const old = copy[field];
    if (typeof old === 'string' && old && Math.random() < 0.5) {
      const at = Math.floor(Math.random() * old.length);
      copy[field] = old.slice(0, at) + any(['A', 'b', '-', '', '\u200b']) + old.slice(at + 1);
    } else copy[field] = any(junk);
    if (same(copy, base)) continue;
    tried++;
    assert.throws(() => verify(copy), undefined, field);
  }
  assert.ok(tried > 5000);
});

test('built-in and JavaScript signatures always agree', () => {
  const both = (sig, bytes, key) => {
    const [a, b] = [verifyBytes(sig, bytes, key), verifyBytes(sig, bytes, key, null)];
    assert.equal(a, b, Buffer.from(key).toString('hex'));
    return a;
  };
  for (let i = 0; i < 60; i++) {
    const secret = randomBytes(32);
    const key = ed25519.getPublicKey(secret);
    const bytes = randomBytes(i);
    const sig = signBytes(secret, bytes);
    assert.deepEqual(sig, signBytes(secret, bytes, null));
    assert.equal(both(sig, bytes, key), true);
    for (const [target, at] of [[sig, i], [key, i % 32]]) {
      const bad = target.slice();
      bad[at] ^= 1 << (i % 8);
      assert.equal(target === sig ? both(bad, bytes, key) : both(sig, bytes, bad), false);
    }
    // The same signature with S + L is a second spelling and must be refused.
    const order = 2n ** 252n + 27742317777372353535851937790883648493n;
    let n = BigInt('0x' + Buffer.from(sig.slice(32)).reverse().toString('hex')) + order;
    const twin = sig.slice();
    for (let j = 32; j < 64; j++) { twin[j] = Number(n & 255n); n >>= 8n; }
    assert.equal(both(twin, bytes, key), false);
  }
  // Weak and oddly spelled keys, with the signature that fools lenient checkers.
  const zero = new Uint8Array(64);
  zero[0] = 1;
  const odd = [0xed, 0xee, 0xff].flatMap(first => [0x7f, 0xff].map(last => {
    const key = new Uint8Array(32).fill(0xff);
    key[0] = first;
    key[31] = last;
    return key;
  }));
  for (const key of [...ED25519_TORSION_SUBGROUP.map(h => Uint8Array.from(Buffer.from(h, 'hex'))), ...odd])
    for (let i = 0; i < 20; i++) assert.equal(both(zero, randomBytes(8), key), false);
});

test('built-in and JavaScript packet encryption always agree', () => {
  for (let i = 0; i < 25; i++) {
    const { publicKey: pub, secretKey } = kem.keygen(randomBytes(32));
    const ready = fast.prepare(secretKey);
    const a = fast.encapsulate(pub);
    const b = kem.encapsulate(pub);
    assert.deepEqual(kem.decapsulate(a.cipherText, secretKey), a.sharedSecret);
    assert.deepEqual(fast.decapsulate(b.cipherText, ready, pub), b.sharedSecret);
    const bad = b.cipherText.slice();
    bad[i * 40] ^= 1;
    assert.deepEqual(fast.decapsulate(bad, ready, pub), kem.decapsulate(bad, secretKey));
  }
  assert.ok(mixKeys().ready, 'this version of Node uses the fast path');
});
