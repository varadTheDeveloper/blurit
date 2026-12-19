import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { newGatewayKey } from './gateway.js';
import { openCardPayload } from './open-network.js';
import { issueInvitation } from './invitation.js';
import {
  createBook, observe, decide, followed, validateBook
} from './peer-book.js';
import { pollPeers, confirmPeer, mountExchange } from './exchange.js';

const IDENTITY = '/relay/v4/identity';
const INTRODUCTIONS = '/relay/v4/introductions';
const NETWORK = 'exchange-test';
const NOW = 1_800_000_000_000;
let port = 21000;

async function peer({
  url = `http://127.0.0.1:${port++}`,
  entry = `http://127.0.0.1:${port++}`,
  network = NETWORK,
  now = NOW,
  share = false,
  revision = 1,
  status = 'active',
  previousPem = null,
  lifetime = 86400000
} = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ format: 'pem', type: 'pkcs8' });
  const origin = publicKey.export({ format: 'jwk' }).x;
  const { pub } = await newGatewayKey();

  // Length-prefixed OHTTP key config, P-256, HKDF-SHA256, AES-128-GCM.
  const config = Buffer.concat([
    Buffer.from([0, 74, 1, 0, 16]),
    Buffer.from(pub, 'base64'),
    Buffer.from([0, 4, 0, 1, 0, 1])
  ]).toString('base64');
  const card = { v: 3, network, origin, url, entry, config };
  card.sig = sign(null, openCardPayload(card), privateKey).toString('base64url');
  const invite = await issueInvitation({
    card, pem, revision, share, status, previousPem, now, lifetime
  });
  return { pem, card, invite, origin };
}

async function revise(p, changes = {}) {
  return issueInvitation({
    card: p.card,
    pem: p.pem,
    revision: p.invite.revision + 1,
    share: p.invite.share,
    now: NOW,
    ...changes
  });
}

async function bookWith(self, peers = [], now = NOW) {
  let book = await createBook(self.invite, now);
  for (const p of peers) {
    book = await observe(book, p.invite, { now });
    book = decide(book, p.origin, 'follow', now);
  }
  return book;
}

function row(book, p) {
  return book.peers.find(r => r.invite.card.origin === p.origin);
}

function envelope(cards = []) {
  return { v: 4, network: NETWORK, cards };
}

function corrupt(invite) {
  const sig = Buffer.from(invite.sig, 'base64url');
  sig[0] ^= 1;
  return { ...invite, sig: sig.toString('base64url') };
}

test('poll contacts only followed publishers and isolates bad introductions', async () => {
  const [self, publisher, candidate, hidden, other, blocked] = await Promise.all([
    peer(), peer(), peer({ share: true }), peer(),
    peer({ network: 'other', share: true }), peer({ share: true })
  ]);
  let book = await bookWith(self, [publisher]);
  book = await observe(book, blocked.invite, { now: NOW });
  book = decide(book, blocked.origin, 'block', NOW);
  const before = structuredClone(book);
  const calls = [];

  const result = await pollPeers(book, {
    now: NOW,
    get: async (base, path, options) => {
      calls.push([base, path]);
      assert.equal(options.local, true);
      assert.ok(options.timeout > 0 && options.limit > 0);
      if (path === IDENTITY) return publisher.invite;
      return envelope([
        null, {}, corrupt(candidate.invite), other.invite, hidden.invite,
        candidate.invite, candidate.invite, blocked.invite
      ]);
    }
  });

  assert.deepEqual(book, before);
  assert.deepEqual(calls, [
    [publisher.card.url, IDENTITY],
    [publisher.card.url, INTRODUCTIONS]
  ]);
  assert.equal(row(result, publisher).checked, NOW);
  assert.equal(row(result, publisher).ok, true);
  assert.equal(row(result, candidate).mode, 'candidate');
  assert.equal(row(result, candidate).source, publisher.origin);
  assert.equal(row(result, blocked).mode, 'block');
  assert.equal(row(result, hidden), undefined);
  assert.equal(row(result, other), undefined);
  assert.equal(result.peers.length, 3);
  assert.deepEqual(followed(result, NOW), [publisher.invite]);
  await validateBook(result, NOW);
});

test('identity failures prevent introductions and preserve the trusted invitation', async () => {
  const [self, publisher] = await Promise.all([peer(), peer()]);
  const impostor = await peer({
    url: publisher.card.url, entry: publisher.card.entry
  });
  const changed = { ...publisher.card, entry: `http://127.0.0.1:${port++}` };
  changed.sig = sign(null, openCardPayload(changed), publisher.pem)
    .toString('base64url');
  const moved = await revise(publisher, { card: changed });
  const conflict = await revise(publisher, { revision: 1, share: true });
  const book = await bookWith(self, [publisher]);

  for (const value of [
    null, impostor.invite, moved, conflict, corrupt(publisher.invite),
    new Error('Timeout')
  ]) {
    const paths = [];
    const result = await pollPeers(book, {
      now: NOW,
      get: async (_, path) => {
        paths.push(path);
        if (value instanceof Error) throw value;
        return value;
      }
    });
    assert.deepEqual(paths, [IDENTITY]);
    assert.deepEqual(row(result, publisher).invite, publisher.invite);
    assert.equal(row(result, publisher).checked, NOW);
    assert.equal(row(result, publisher).ok, false);
  }
});

test('signed revisions update identity and stale responses cannot roll it back', async () => {
  const [self, publisher] = await Promise.all([peer(), peer()]);
  const book = await bookWith(self, [publisher]);
  const newer = await revise(publisher, { share: true });
  const updated = await pollPeers(book, {
    now: NOW,
    get: async (_, path) => path === IDENTITY ? newer : envelope()
  });
  assert.deepEqual(row(updated, publisher).invite, newer);
  assert.equal(row(updated, publisher).ok, true);

  const paths = [];
  const result = await pollPeers(updated, {
    now: NOW,
    get: async (_, path) => {
      paths.push(path);
      return publisher.invite;
    }
  });
  assert.deepEqual(paths, [IDENTITY]);
  assert.deepEqual(row(result, publisher).invite, newer);
  assert.equal(row(result, publisher).ok, false);
});

test('signed revocation stops polling the publisher', async () => {
  const [self, publisher] = await Promise.all([peer(), peer()]);
  const book = await bookWith(self, [publisher]);
  const revoked = await revise(publisher, { status: 'revoked' });
  const paths = [];
  const get = async (_, path) => {
    paths.push(path);
    return revoked;
  };
  const result = await pollPeers(book, { now: NOW, get });
  assert.equal(row(result, publisher).mode, 'revoked');
  assert.deepEqual(followed(result, NOW), []);
  await pollPeers(result, { now: NOW, get });
  assert.deepEqual(paths, [IDENTITY]);
});

test('rotation requires the old key and never automatically follows the new key', async () => {
  const [self, publisher] = await Promise.all([peer(), peer()]);
  const replacement = await peer({
    url: publisher.card.url,
    entry: publisher.card.entry,
    previousPem: publisher.pem,
    revision: 2,
    share: true
  });
  const book = await bookWith(self, [publisher]);
  const invalid = {
    ...replacement.invite,
    rotation: publisher.invite.sig
  };
  const rejected = await pollPeers(book, {
    now: NOW, get: async () => invalid
  });
  assert.deepEqual(followed(rejected, NOW), [publisher.invite]);
  assert.equal(row(rejected, replacement), undefined);

  const calls = [];
  const result = await pollPeers(book, {
    now: NOW,
    get: async (base, path) => {
      calls.push([base, path]);
      return replacement.invite;
    }
  });
  assert.deepEqual(calls, [[publisher.card.url, IDENTITY]]);
  assert.equal(row(result, replacement).mode, 'candidate');
  assert.deepEqual(followed(result, NOW), []);
  await validateBook(result, NOW);
});

test('invalid introduction envelopes fail health without admitting cards', async () => {
  const [self, publisher, candidate] = await Promise.all([
    peer(), peer(), peer({ share: true })
  ]);
  const book = await bookWith(self, [publisher]);
  for (const data of [
    null,
    { ...envelope(), v: 3 },
    { ...envelope([candidate.invite]), network: 'other' },
    { ...envelope(), extra: true },
    envelope({}),
    envelope(Array(17).fill(candidate.invite))
  ]) {
    const result = await pollPeers(book, {
      now: NOW,
      get: async (_, path) => path === IDENTITY ? publisher.invite : data
    });
    assert.equal(row(result, publisher).ok, false);
    assert.equal(row(result, candidate), undefined);
  }
});

test('concurrent polls share a three-request ceiling', async () => {
  const self = await peer();
  const peers = await Promise.all(Array.from({ length: 5 }, () => peer()));
  const book = await bookWith(self, peers);
  const byURL = new Map(peers.map(p => [p.card.url, p.invite]));
  let running = 0;
  let peak = 0;
  let calls = 0;
  const get = async (base, path) => {
    calls++;
    running++;
    peak = Math.max(peak, running);
    try {
      await delay(5);
      return path === IDENTITY ? byURL.get(base) : envelope();
    } finally {
      running--;
    }
  };
  const results = await Promise.all([
    pollPeers(book, { now: NOW, get }),
    pollPeers(book, { now: NOW, get })
  ]);
  assert.equal(calls, 20);
  assert.ok(peak <= 3);
  for (const result of results) {
    assert.ok(result.peers.every(r => r.ok && r.checked === NOW));
  }
});

test('confirmation requires an exact active signed invitation', async () => {
  const [self, candidate] = await Promise.all([peer(), peer()]);
  let book = await bookWith(self);
  book = await observe(book, candidate.invite, { now: NOW });
  const calls = [];
  const confirmed = await confirmPeer(book, candidate.origin, {
    now: NOW,
    get: async (base, path) => {
      calls.push([base, path]);
      return candidate.invite;
    }
  });
  assert.deepEqual(calls, [[candidate.card.url, IDENTITY]]);
  assert.deepEqual(confirmed, candidate.invite);
  assert.notEqual(confirmed, candidate.invite);
  assert.equal(row(book, candidate).mode, 'candidate');

  for (const value of [
    corrupt(candidate.invite),
    await revise(candidate),
    await revise(candidate, { status: 'revoked' }),
    { ...candidate.invite, extra: true }
  ]) {
    await assert.rejects(confirmPeer(book, candidate.origin, {
      now: NOW, get: async () => value
    }));
  }

  const blocked = decide(book, candidate.origin, 'block', NOW);
  let dialed = false;
  const get = async () => {
    dialed = true;
    return candidate.invite;
  };
  await assert.rejects(confirmPeer(blocked, candidate.origin, { now: NOW, get }));
  await assert.rejects(confirmPeer(book, self.origin, { now: NOW, get }));
  await assert.rejects(confirmPeer(book, candidate.origin, {
    now: candidate.invite.expires, get
  }));
  assert.equal(dialed, false);
});

test('expired follows and non-follow modes are never dialed', async () => {
  const [self, expired, muted, ignored, blocked, candidate] = await Promise.all([
    peer(), peer({ lifetime: 1000 }), peer(), peer(), peer(), peer()
  ]);
  let book = await bookWith(self, [expired]);
  for (const [p, mode] of [
    [muted, 'mute'], [ignored, 'ignore'], [blocked, 'block'],
    [candidate, 'candidate']
  ]) {
    book = await observe(book, p.invite, { now: NOW });
    if (mode !== 'candidate') book = decide(book, p.origin, mode, NOW);
  }
  let calls = 0;
  const result = await pollPeers(book, {
    now: NOW + 1000,
    get: async () => { calls++; }
  });
  assert.equal(calls, 0);
  assert.deepEqual(result, book);
});

test('loopback exchange publishes only opted-in invitations and withholds expired identity', async t => {
  const app = express();
  let published;
  mountExchange(app, async () => published);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const now = Date.now() - 1000;
  const [publisher, shared, hidden, reader] = await Promise.all([
    peer({ url, now, share: true }),
    peer({ now, share: true }),
    peer({ now }),
    peer({ now })
  ]);
  published = await bookWith(publisher, [shared, hidden], now);

  const identity = await fetch(url + IDENTITY, { redirect: 'error' });
  assert.equal(identity.status, 200);
  assert.equal(identity.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await identity.json(), publisher.invite);

  const response = await fetch(url + INTRODUCTIONS, { redirect: 'error' });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(Object.keys(data).sort(), ['cards', 'network', 'v']);
  assert.equal(data.v, 4);
  assert.equal(data.network, NETWORK);
  assert.equal(data.cards.length, 2);
  assert.ok(data.cards.every(invite => invite.share === true));
  assert.deepEqual(
    data.cards.find(invite => invite.card.origin === shared.origin),
    shared.invite
  );
  assert.deepEqual(
    data.cards.find(invite => invite.card.origin === publisher.origin),
    publisher.invite
  );

  const book = await bookWith(reader, [publisher], now);
  const result = await pollPeers(book);
  assert.equal(row(result, publisher).ok, true);
  assert.equal(row(result, shared).mode, 'candidate');
  assert.equal(row(result, hidden), undefined);
  assert.deepEqual(await confirmPeer(book, publisher.origin), publisher.invite);

  const expired = await peer({ url, now: now - 60000, lifetime: 1000 });
  published = await createBook(expired.invite, now - 60000);
  for (const path of [IDENTITY, INTRODUCTIONS]) {
    const withheld = await fetch(url + path, { redirect: 'error' });
    assert.equal(withheld.status, 404);
    assert.equal(await withheld.text(), '');
  }
});
