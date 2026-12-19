import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { generateKey, identity, TTL } from './protocol.js';
import { signSnapshot, verifySnapshot } from './snapshots.js';
import { openStore } from './storage.js';
import { meshRoutes } from './mesh.js';
import { makeDelta, applyDelta, mountDelta } from './delta.js';

function fixture() {
  const pem = generateKey();
  const owner = identity(pem);
  const { origin } = owner;
  const network = 'delta-test';
  const time = Date.now();
  const options = (now = time) => ({ origin, network, now });
  const sign = (revision, events, now = time) =>
    signSnapshot({ origin, network, pem, revision, events, now });
  return { owner, origin, network, pem, time, options, sign };
}

test('unchanged and incremental snapshots omit known event bodies', () => {
  const { owner, time, sign, options } = fixture();
  const events = Array.from({ length: 30 }, (_, i) =>
    owner.post(`Message ${i}`, time, i + 1));
  const base = sign(30, events);
  const refreshed = sign(30, events, time + 1);
  const delta = makeDelta(refreshed, 30);
  assert.equal(delta.count, 30);
  assert.deepEqual(delta.events, []);
  assert.ok(JSON.stringify(delta).length < JSON.stringify(refreshed).length / 5);
  assert.deepEqual(applyDelta(base, delta, options(time + 1)), refreshed);

  const added = owner.post('New', time + 2, 31);
  const next = sign(31, [...events, added], time + 2);
  const wire = JSON.parse(JSON.stringify(makeDelta(next, 30)));
  assert.deepEqual(wire.events, [added]);
  assert.deepEqual(applyDelta(base, wire, options(time + 2)), next);
  assert.equal(base.events.length, 30);
});

test('removals replace posts in sequence order and cannot be resurrected', () => {
  const { owner, time, sign, options } = fixture();
  const x = owner.post('First', time, 1);
  const y = owner.post('Second', time, 2);
  const base = sign(2, [x, y]);
  const removal = owner.remove(x, 3);
  const z = owner.post('Third', time, 4);
  const next = sign(4, [y, removal, z]);
  const delta = makeDelta(next, 2);
  assert.deepEqual(delta.events, [removal, z]);
  assert.deepEqual(applyDelta({ ...base, withheld: true }, delta, options()), next);
  assert.equal(base.events[0].kind, 'post');

  const resurrection = sign(5, [x, y, z]);
  assert.throws(() => applyDelta(next, makeDelta(resurrection, 4), options()));
  const omitted = sign(4, [removal, z]);
  assert.throws(() => applyDelta(base, makeDelta(omitted, 2), options()));
});

test('rejects rollback, stale heads, future heads and incompatible peers', () => {
  const { owner, time, sign, options } = fixture();
  const x = owner.post('Known', time - 10, 1);
  const base = sign(1, [x]);
  const delta = makeDelta(base, 1);
  assert.throws(() => makeDelta(base, 2));
  assert.throws(() => makeDelta(base, -1));
  assert.throws(() => applyDelta(base, { ...delta, revision: 0 }, options()));
  const older = sign(1, [x], time - 1);
  assert.throws(() => applyDelta(base, makeDelta(older, 1), options()));
  assert.throws(() => applyDelta(base, delta, options(time + 120000)));
  assert.throws(() => applyDelta(base, delta, options(time - 1)));
  assert.throws(() => applyDelta(base, delta, { ...options(), network: 'other' }));
  assert.throws(() => applyDelta(base, delta, {
    ...options(), origin: identity(generateKey()).origin,
  }));
});

test('rejects tampering, duplicate events, invalid ordering and cursor mismatches', () => {
  const { owner, time, sign, options } = fixture();
  const x = owner.post('A', time, 1);
  const y = owner.post('B', time, 2);
  const z = owner.post('C', time, 3);
  const base = sign(1, [x]);
  const next = sign(3, [x, y, z]);
  const delta = makeDelta(next, 1);
  for (const change of [
    { after: 0 },
    { after: '1' },
    { count: 2 },
    { count: 1001 },
    { events: [z, y] },
    { events: [y, y] },
    { events: [x, z] },
    { events: [y] },
    { events: [{ ...y, text: 'Altered' }, z] },
    { events: [owner.post('Different', time, 2), z] },
    { sig: base.sig },
    { revision: 4 },
    { extra: true },
  ]) {
    assert.throws(() => applyDelta(base, { ...delta, ...change }, options()));
  }
});

test('discovery and incomplete history require a full snapshot fallback', () => {
  const { owner, time, sign, options } = fixture();
  const x = owner.post('Known', time, 1);
  const y = owner.post('New', time, 2);
  const full = sign(2, [x, y]);
  assert.throws(() => applyDelta(null, makeDelta(full, 0), options()));
  const incomplete = { ...sign(1, [x]), events: [], withheld: true };
  assert.throws(() => applyDelta(incomplete, makeDelta(full, 1), options()));
  assert.deepEqual(verifySnapshot(full, options()), full);

  const empty = sign(0, []);
  assert.deepEqual(applyDelta(empty, makeDelta(full, 0), options()), full);
});

test('expiry follows signed issuance and missing signed siblings force fallback', () => {
  const { owner, time, sign, options } = fixture();
  const old = owner.post('Old', time - TTL + 10, 1);
  const live = owner.post('Live', time, 2);
  const base = sign(2, [old, live]);
  const next = sign(2, [live], time + 10);
  const delta = makeDelta(next, 2);
  assert.deepEqual(delta.events, []);
  assert.deepEqual(applyDelta(base, delta, options(time + 10)), next);

  const swept = { ...base, events: [live], withheld: false };
  assert.deepEqual(applyDelta(swept, delta, options(time + 10)), next);
  assert.throws(() => applyDelta(swept, makeDelta(base, 2), options(time + 10)));
  assert.deepEqual(applyDelta(base, makeDelta(base, 2), options(time + 10)), base);
});

test('HTTP delta validates parameters and never serves hidden or expired posts', async t => {
  const { owner, origin, network, pem, time } = fixture();
  let instant = time;
  const doc = {
    network, version: 1, expires: time + 3 * TTL, nodes: [{ origin }],
  };
  const store = await openStore({
    sqlite: ':memory:', origin, peers: [], mesh: { ...doc, fingerprint: 'fixture' },
  });
  t.after(() => store.close());
  const routes = meshRoutes({ doc, store, origin, pem, now: () => instant });
  const app = express();
  mountDelta(app, routes.snapshot);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const get = (after, source = origin) =>
    fetch(`http://127.0.0.1:${server.address().port}/relay/v4/delta/${source}/${after}`);

  const x = await store.publish(seq => owner.post('Private after hiding', instant, seq));
  const base = await routes.snapshot(origin);
  const y = await store.publish(seq => owner.post('Visible', instant, seq));
  const response = await get(1);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const delta = await response.json();
  assert.deepEqual(delta.events, [y]);
  assert.deepEqual(applyDelta(base, delta, { origin, network, now: instant }),
    await routes.snapshot(origin));

  for (const after of ['-1', '01', '1.5', '1e2', '9007199254740992', '3'])
    assert.equal((await get(after)).status, 400);
  assert.equal((await get(0, 'bad')).status, 400);
  assert.equal((await get(0, identity(generateKey()).origin)).status, 404);

  assert.ok(await store.hide(x.id, instant));
  assert.equal((await get(0)).status, 404);
  assert.equal((await get(2)).status, 404);

  const removal = await store.remove(x.id, (seq, event) => owner.remove(event, seq), instant);
  const removed = await (await get(2)).json();
  assert.deepEqual(removed.events, [removal]);
  assert.equal(JSON.stringify(removed).includes('Private after hiding'), false);

  instant += TTL;
  const expired = await (await get(0)).json();
  assert.equal(expired.count, 0);
  assert.deepEqual(expired.events, []);
});
