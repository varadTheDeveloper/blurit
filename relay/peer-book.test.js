import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, sign } from 'node:crypto';
import { generateKey, identity } from './protocol.js';
import { openCardPayload } from './open-network.js';
import { issueInvitation } from './invitation.js';
import {
  createBook,
  validateBook,
  observe,
  decide,
  followed,
  introductions
} from './peer-book.js';

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const NETWORK = 'blurit-test';
let serial = 0;

function makeConfig() {
  const key = createECDH('prime256v1');
  const pub = key.generateKeys();

  // Length-prefixed OHTTP configuration: P-256, HKDF-SHA256, AES-128-GCM.
  return Buffer.concat([
    Buffer.from('004a010010', 'hex'),
    pub,
    Buffer.from('000400010001', 'hex')
  ]).toString('base64');
}

function makeCard({ network, url, entry, pem, config }) {
  const card = {
    v: 3,
    network,
    origin: identity(pem).origin,
    url,
    entry,
    config
  };

  return {
    ...card,
    sig: sign(null, openCardPayload(card), pem).toString('base64url')
  };
}

function peer({ local = false, network = NETWORK } = {}) {
  const n = ++serial;
  const pem = generateKey();
  const url = local
    ? `http://127.0.0.1:${10000 + n * 2}`
    : `https://peer-${n}.example.com`;
  const entry = local
    ? `http://127.0.0.1:${10001 + n * 2}`
    : `https://entry-${n}.example.com`;
  const config = makeConfig();

  return {
    pem,
    origin: identity(pem).origin,
    network,
    url,
    entry,
    config
  };
}

async function invitation(owner, options = {}) {
  const {
    revision = 1,
    share = false,
    status = 'active',
    previousPem = null,
    now = NOW,
    lifetime = DAY,
    ...routes
  } = options;

  const card = await makeCard({ ...owner, ...routes });
  return issueInvitation({
    card,
    pem: owner.pem,
    revision,
    share,
    status,
    previousPem,
    now,
    lifetime
  });
}

async function fresh(options = {}) {
  const owner = peer(options);
  const self = await invitation(owner, { share: options.share ?? false });
  return createBook(self, NOW);
}

async function addFollow(book, owner, options = {}) {
  const next = await observe(book, await invitation(owner, options), {
    now: NOW
  });
  return decide(next, owner.origin, 'follow', NOW);
}

function row(book, owner) {
  return book.peers.find(item => item.invite.card.origin === owner.origin);
}

function reverseKeys(value) {
  return Object.fromEntries(Object.entries(value).reverse());
}

test('creates a verified standalone book and returns independent copies', async () => {
  const owner = peer();
  const self = await invitation(owner);
  const book = await createBook(self, NOW);

  assert.deepEqual(book, {
    v: 1,
    self,
    network: NETWORK,
    local: false,
    peers: []
  });

  assert.notEqual(book.self, self);
  assert.notEqual(book.self.card, self.card);

  const copy = await validateBook(book, NOW);
  assert.deepEqual(copy, book);
  assert.notEqual(copy, book);
  assert.notEqual(copy.self.card, book.self.card);

  copy.self.card.url = 'https://changed.example.com';
  assert.equal(book.self.card.url, owner.url);
  assert.deepEqual(followed(book, NOW), []);
  assert.deepEqual(introductions(book, NOW), []);
});

test('local books stay isolated from public books and other networks', async () => {
  const local = await fresh({ local: true });
  const remote = await fresh();
  const loopback = await invitation(peer({ local: true }));
  const publicInvite = await invitation(peer());

  assert.equal(local.local, true);
  assert.equal(remote.local, false);

  const next = await observe(local, loopback, { now: NOW });
  assert.equal(next.peers.length, 1);

  await assert.rejects(observe(local, publicInvite, { now: NOW }));
  await assert.rejects(observe(remote, loopback, { now: NOW }));
  await assert.rejects(observe(remote,
    await invitation(peer({ network: 'another-network' })), { now: NOW }));
  await assert.rejects(observe(remote, remote.self, { now: NOW }));
  await assert.rejects(validateBook({ ...local, local: false }, NOW));
});

test('observation never follows automatically and preserves operator decisions', async () => {
  const book = await fresh({ share: true });
  const owner = peer();
  const invite = await invitation(owner, { share: true });
  const candidate = await observe(book, invite, { now: NOW });

  assert.deepEqual(book.peers, []);
  assert.deepEqual(candidate.peers, [{
    invite,
    mode: 'candidate',
    source: 'manual',
    checked: 0,
    ok: false
  }]);

  assert.deepEqual(followed(candidate, NOW), []);
  assert.deepEqual(introductions(candidate, NOW), [book.self]);

  const following = decide(candidate, owner.origin, 'follow', NOW);
  assert.equal(row(candidate, owner).mode, 'candidate');
  assert.deepEqual(followed(following, NOW), [invite]);
  assert.deepEqual(introductions(following, NOW), [book.self, invite]);

  for (const mode of ['mute', 'ignore', 'block']) {
    const hidden = decide(following, owner.origin, mode, NOW);
    const renewed = await observe(hidden, await invitation(owner, {
      revision: 2,
      share: true
    }), { now: NOW });

    assert.equal(row(renewed, owner).mode, mode);
    assert.deepEqual(followed(renewed, NOW), []);
    assert.deepEqual(introductions(renewed, NOW), [book.self]);
  }

  const returned = followed(following, NOW);
  returned[0].card.url = 'https://changed.example.com';
  assert.equal(row(following, owner).invite.card.url, owner.url);

  const shared = introductions(following, NOW);
  shared[0].share = false;
  assert.equal(following.self.share, true);
  assert.equal(Object.hasOwn(shared[1], 'source'), false);
  assert.equal(Object.hasOwn(shared[1], 'mode'), false);
  assert.equal(Object.hasOwn(shared[1], 'checked'), false);
  assert.equal(Object.hasOwn(shared[1], 'ok'), false);
});

test('only active followed sources may supply introductions', async () => {
  const source = peer();
  const target = peer();
  const privateInvite = await invitation(target);
  const shared = await invitation(target, { share: true });
  const initial = await fresh();
  const candidate = await observe(initial, await invitation(source), {
    now: NOW
  });
  const options = { source: source.origin, now: NOW };

  await assert.rejects(observe(initial, shared, options));
  await assert.rejects(observe(candidate, shared, options));

  const book = decide(candidate, source.origin, 'follow', NOW);
  await assert.rejects(observe(book, privateInvite, options));

  const discovered = await observe(book, shared, options);
  assert.equal(row(discovered, target).source, source.origin);
  assert.equal(row(discovered, target).mode, 'candidate');
  assert.deepEqual(followed(discovered, NOW), [row(book, source).invite]);

  const ownUpdate = await invitation(source, { revision: 2, share: false });
  const refreshed = await observe(book, ownUpdate, options);
  assert.equal(row(refreshed, source).mode, 'follow');
  assert.deepEqual(introductions(refreshed, NOW), []);

  const muted = decide(book, source.origin, 'mute', NOW);
  await assert.rejects(observe(muted, shared, options));

  const later = await invitation(target, { now: NOW + DAY, share: true });
  await assert.rejects(observe(book, later, {
    source: source.origin,
    now: NOW + DAY
  }));

  const manual = await observe(initial, privateInvite, { now: NOW });
  assert.equal(row(manual, target).source, 'manual');
});

test('revision floor rejects stale and conflicting claims, including while blocked', async () => {
  const owner = peer();
  const first = await invitation(owner);
  const initial = await observe(await fresh(), first, { now: NOW });
  const blocked = decide(initial, owner.origin, 'block', NOW);
  const latest = await invitation(owner, { revision: 5, share: true });
  const updated = await observe(blocked, latest, { now: NOW });

  assert.equal(row(updated, owner).mode, 'block');
  assert.equal(row(updated, owner).invite.revision, 5);
  assert.equal(row(blocked, owner).invite.revision, 1);

  await assert.rejects(observe(updated, first, { now: NOW }), /stale/i);
  await assert.rejects(observe(updated, await invitation(owner, {
    revision: 4
  }), { now: NOW }), /stale/i);

  await assert.rejects(observe(updated, await invitation(owner, {
    revision: 5,
    share: false
  }), { now: NOW }), /conflict/i);

  const reordered = reverseKeys(latest);
  reordered.card = reverseKeys(latest.card);
  const replay = await observe(updated, reordered, { now: NOW });
  assert.deepEqual(replay, updated);
  assert.notEqual(replay.peers[0].invite, updated.peers[0].invite);

  for (const mode of ['candidate', 'follow', 'mute', 'ignore']) {
    assert.throws(() => decide(updated, owner.origin, mode, NOW), /unblock/i);
  }

  const unblocked = decide(updated, owner.origin, 'unblock', NOW);
  assert.equal(row(unblocked, owner).mode, 'candidate');
  assert.deepEqual(followed(unblocked, NOW), []);
  await assert.rejects(observe(unblocked, first, { now: NOW }));

  const reviewed = decide(unblocked, owner.origin, 'follow', NOW);
  assert.deepEqual(followed(reviewed, NOW), [latest]);
  assert.throws(() => decide(reviewed, owner.origin, 'unblock', NOW));
});

test('unchanged renewals preserve follow while route and config changes require review', async () => {
  const owner = peer();
  const book = await addFollow(await fresh(), owner, { share: true });
  row(book, owner).checked = NOW;
  row(book, owner).ok = true;

  const renewal = await invitation(owner, { revision: 2, share: false });
  const renewed = await observe(book, renewal, { now: NOW });

  assert.deepEqual(followed(renewed, NOW), [renewal]);
  assert.deepEqual(introductions(renewed, NOW), []);
  assert.equal(row(renewed, owner).checked, NOW);
  assert.equal(row(renewed, owner).ok, true);

  for (const change of [
    { url: 'https://new-peer.example.com' },
    { entry: 'https://new-entry.example.com' },
    { config: makeConfig() }
  ]) {
    const changed = await invitation(owner, {
      revision: 3,
      share: true,
      ...change
    });
    const quarantined = await observe(renewed, changed, { now: NOW });

    assert.equal(row(quarantined, owner).mode, 'candidate');
    assert.equal(row(quarantined, owner).checked, 0);
    assert.equal(row(quarantined, owner).ok, false);
    assert.deepEqual(followed(quarantined, NOW), []);
    assert.deepEqual(introductions(quarantined, NOW), []);

    const reviewed = decide(quarantined, owner.origin, 'follow', NOW);
    assert.deepEqual(followed(reviewed, NOW), [changed]);
  }

  assert.equal(row(book, owner).invite.revision, 1);
});

test('expired stored invitations remain verifiable but never eligible', async () => {
  const owner = peer();
  const book = await addFollow(await fresh({ share: true }), owner, {
    share: true
  });
  const expiry = NOW + DAY;
  const stored = await validateBook(book, expiry);

  assert.deepEqual(stored, book);
  assert.deepEqual(followed(stored, expiry), []);
  assert.deepEqual(introductions(stored, expiry), []);
  assert.throws(() => decide(stored, owner.origin, 'follow', expiry));
  await assert.rejects(createBook(book.self, expiry));
  await assert.rejects(observe(stored, row(book, owner).invite, {
    now: expiry
  }));

  const freshInvite = await invitation(owner, {
    revision: 2,
    now: expiry,
    share: true
  });
  const refreshed = await observe(stored, freshInvite, { now: expiry });
  assert.deepEqual(followed(refreshed, expiry), [freshInvite]);
  assert.deepEqual(introductions(refreshed, expiry), [freshInvite]);
});

test('revocation is permanent even after expiry and higher active revisions', async () => {
  const owner = peer();
  const book = await addFollow(await fresh(), owner, { share: true });
  const revoked = await invitation(owner, {
    revision: 2,
    status: 'revoked'
  });
  const stopped = await observe(book, revoked, { now: NOW });

  assert.equal(row(stopped, owner).mode, 'revoked');
  assert.deepEqual(followed(stopped, NOW), []);
  assert.deepEqual(introductions(stopped, NOW), []);
  assert.deepEqual(await observe(stopped, revoked, { now: NOW }), stopped);

  for (const mode of ['candidate', 'follow', 'block', 'unblock', 'mute']) {
    assert.throws(() => decide(stopped, owner.origin, mode, NOW));
  }

  const later = NOW + DAY;
  const restored = await validateBook(stopped, later);
  await assert.rejects(observe(restored, await invitation(owner, {
    revision: 3,
    now: later
  }), { now: later }), /revoked/i);

  await assert.rejects(observe(restored, await invitation(peer(), {
    revision: 4,
    previousPem: owner.pem,
    now: later
  }), { now: later }));

  const unknown = await observe(await fresh(), revoked, { now: NOW });
  assert.equal(row(unknown, owner).mode, 'revoked');
});

test('double-signed rotations retire old keys and quarantine replacements', async () => {
  const old = peer();
  const next = peer();
  const initial = await addFollow(await fresh(), old, { share: true });
  const rotation = await invitation(next, {
    revision: 2,
    previousPem: old.pem,
    share: true
  });

  const tampered = structuredClone(rotation);
  tampered.rotation = tampered.rotation[0] === 'A'
    ? `B${tampered.rotation.slice(1)}`
    : `A${tampered.rotation.slice(1)}`;

  await assert.rejects(observe(initial, tampered, { now: NOW }));
  assert.equal(row(initial, old).mode, 'follow');

  const rotated = await observe(initial, rotation, { now: NOW });
  assert.equal(row(rotated, old).mode, 'revoked');
  assert.equal(row(rotated, next).mode, 'candidate');
  assert.deepEqual(followed(rotated, NOW), []);
  assert.deepEqual(introductions(rotated, NOW), []);
  assert.deepEqual(await validateBook(rotated, NOW), rotated);
  assert.deepEqual(await observe(rotated, rotation, { now: NOW }), rotated);

  assert.throws(() => decide(rotated, old.origin, 'follow', NOW));
  await assert.rejects(observe(rotated, await invitation(old, {
    revision: 9
  }), { now: NOW }));

  await assert.rejects(observe(rotated, await invitation(peer(), {
    revision: 10,
    previousPem: old.pem
  }), { now: NOW }));

  const approved = decide(rotated, next.origin, 'follow', NOW);
  assert.deepEqual(followed(approved, NOW), [rotation]);

  const renewal = await invitation(next, { revision: 3, share: true });
  const renewed = await observe(approved, renewal, { now: NOW });
  assert.deepEqual(followed(renewed, NOW), [renewal]);
  assert.equal(row(renewed, old).mode, 'revoked');
  assert.deepEqual(await validateBook(renewed, NOW), renewed);
});

test('rotation carries blocks forward and cannot roll back the revision floor', async () => {
  const old = peer();
  const next = peer();
  const candidate = await observe(await fresh(), await invitation(old, {
    revision: 5
  }), { now: NOW });
  const blocked = decide(candidate, old.origin, 'block', NOW);

  await assert.rejects(observe(blocked, await invitation(next, {
    revision: 4,
    previousPem: old.pem
  }), { now: NOW }));

  const rotation = await invitation(next, {
    revision: 6,
    previousPem: old.pem,
    share: true
  });
  const rotated = await observe(blocked, rotation, { now: NOW });

  assert.equal(row(rotated, old).mode, 'revoked');
  assert.equal(row(rotated, next).mode, 'block');
  assert.throws(() => decide(rotated, next.origin, 'follow', NOW));
  assert.deepEqual(introductions(rotated, NOW), []);

  const renewed = await observe(rotated, await invitation(next, {
    revision: 7
  }), { now: NOW });
  assert.equal(row(renewed, next).mode, 'block');

  const unblocked = decide(renewed, next.origin, 'unblock', NOW);
  assert.equal(row(unblocked, next).mode, 'candidate');
  assert.deepEqual(followed(unblocked, NOW), []);
});

test('limits pending introductions per source without evicting existing records', async () => {
  const source = peer();
  let book = await addFollow(await fresh(), source);
  const options = { source: source.origin, now: NOW };
  const targets = [];

  for (let i = 0; i < 24; i++) {
    const owner = peer();
    targets.push(owner);
    book = await observe(book, await invitation(owner, { share: true }), options);
  }

  const extra = await invitation(peer(), { share: true });
  await assert.rejects(observe(book, extra, options), /pending/i);
  assert.equal(book.peers.length, 25);

  const renewal = await invitation(targets[0], { revision: 2, share: true });
  book = await observe(book, renewal, options);
  assert.equal(book.peers.length, 25);

  book = decide(book, targets[0].origin, 'ignore', NOW);
  book = await observe(book, extra, options);
  assert.equal(book.peers.length, 26);

  const manual = await observe(book, await invitation(peer()), { now: NOW });
  assert.equal(manual.peers.length, 27);
});

test('limits followed peers to fifteen and introductions to sixteen', async () => {
  let book = await fresh({ share: true });

  for (let i = 0; i < 15; i++) {
    book = await addFollow(book, peer(), { share: true });
  }

  assert.equal(followed(book, NOW).length, 15);
  assert.equal(introductions(book, NOW).length, 16);
  assert.equal(introductions(book, NOW)[0].sig, book.self.sig);

  const extra = peer();
  const pending = await observe(book, await invitation(extra, {
    share: true
  }), { now: NOW });

  assert.throws(() => decide(pending, extra.origin, 'follow', NOW), /limit/i);
  assert.equal(row(pending, extra).mode, 'candidate');

  const invalid = structuredClone(pending);
  row(invalid, extra).mode = 'follow';
  await assert.rejects(validateBook(invalid, NOW));
});

test('bounds total records and rejects oversized or sparse peer arrays', async () => {
  let book = await fresh();

  for (let i = 0; i < 256; i++) {
    const owner = peer();
    book = await observe(book, await invitation(owner), { now: NOW });
    book = decide(book, owner.origin, 'ignore', NOW);
  }

  assert.equal(book.peers.length, 256);
  await assert.rejects(observe(book, await invitation(peer()), {
    now: NOW
  }), /full/i);

  await assert.rejects(validateBook({
    ...book,
    peers: [...book.peers, book.peers[0]]
  }, NOW));

  await assert.rejects(validateBook({ ...book, peers: new Array(4) }, NOW));
  await assert.rejects(validateBook({
    ...book,
    peers: new Array(1_000_000)
  }, NOW));
});

test('rejects malformed state, invalid signatures and unrelated properties', async () => {
  const owner = peer();
  const book = await addFollow(await fresh(), owner);
  const invite = await invitation(peer(), { share: true });

  for (const mutate of [
    value => { value.v = 2; },
    value => { value.network = 'wrong'; },
    value => { value.extra = true; },
    value => { value.peers.push(value.peers[0]); },
    value => { value.peers[0].mode = 'automatic'; },
    value => { value.peers[0].source = 'unknown'; },
    value => { value.peers[0].checked = -1; },
    value => { value.peers[0].ok = 1; },
    value => { value.peers[0].notes = 'private'; },
    value => { value.peers[0].invite.revision++; },
    value => { value.peers[0].invite.card.url = 'https://wrong.example.com'; },
    value => { value.peers[0].invite = value.self; },
    value => { value.self.share = !value.self.share; }
  ]) {
    const invalid = structuredClone(book);
    mutate(invalid);
    await assert.rejects(validateBook(invalid, NOW));
  }

  for (const mutate of [
    value => { value.share = false; },
    value => { value.revision = Number.MAX_SAFE_INTEGER + 1; },
    value => { value.card.config = 'A'.repeat(100_000); },
    value => { value.card.url = 'https://' + 'a'.repeat(100_000); },
    value => { value.sig = 'A'.repeat(100_000); },
    value => { value.extra = {}; },
    value => { value.card.extra = true; },
    value => { value[Symbol('extra')] = true; }
  ]) {
    const invalid = structuredClone(invite);
    mutate(invalid);
    await assert.rejects(observe(book, invalid, { now: NOW }));
  }

  let accessed = false;
  const accessor = structuredClone(invite);
  Object.defineProperty(accessor, 'share', {
    enumerable: true,
    get() {
      accessed = true;
      return true;
    }
  });

  await assert.rejects(observe(book, accessor, { now: NOW }));
  assert.equal(accessed, false);
  assert.throws(() => decide(book, owner.origin, 'revoked', NOW));
  assert.throws(() => decide(book, peer().origin, 'follow', NOW));
  assert.throws(() => followed(book, NaN));
  assert.throws(() => introductions(book, -1));
});

test('snapshots inputs before asynchronous verification', async () => {
  const book = await fresh();
  const owner = peer();
  const invite = structuredClone(await invitation(owner, { share: true }));
  const expected = structuredClone(invite);
  const observing = observe(book, invite, { now: NOW });

  invite.share = false;
  invite.card.url = 'https://changed.example.com';
  book.network = 'changed';

  const result = await observing;
  assert.equal(result.network, NETWORK);
  assert.deepEqual(row(result, owner).invite, expected);

  const validating = validateBook(result, NOW);
  result.peers[0].mode = 'follow';
  result.peers[0].invite.card.entry = 'https://changed.example.com';
  result.self.share = true;

  const verified = await validating;
  assert.equal(verified.peers[0].mode, 'candidate');
  assert.equal(verified.peers[0].invite.card.entry, owner.entry);
  assert.equal(verified.self.share, false);
});

test('rejects duplicate followed routes and gateway configurations', async () => {
  const first = peer();
  const book = await addFollow(await fresh(), first);

  for (const routes of [
    { url: first.url },
    { entry: first.url },
    { url: first.entry },
    { entry: first.entry },
    { config: first.config },
    { url: book.self.card.url }
  ]) {
    const other = peer();
    const pending = await observe(book, await invitation(other, routes), {
      now: NOW
    });
    assert.throws(() => decide(pending, other.origin, 'follow', NOW));
    assert.deepEqual(followed(pending, NOW), [row(book, first).invite]);
  }
});
