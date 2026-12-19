import { verifyInvitation } from './invitation.js';
import { validOrigin } from './protocol.js';

const MAX_PEERS = 256;
const MAX_PENDING = 24;
const MAX_FOLLOWED = 15;

const MODES = new Set([
  'candidate', 'follow', 'mute', 'block', 'ignore', 'revoked'
]);

const INVITE_FIELDS = [
  'v', 'card', 'revision', 'issued', 'expires', 'share',
  'status', 'previous', 'sig', 'rotation'
];

const CARD_FIELDS = [
  'v', 'network', 'origin', 'url', 'entry', 'config', 'sig'
];

function check(condition, message = 'Invalid peer book') {
  if (!condition) throw new Error(message);
}

function timestamp(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function field(object, name) {
  const descriptor = Object.getOwnPropertyDescriptor(object, name);
  check(descriptor?.enumerable && Object.hasOwn(descriptor, 'value'));
  return descriptor.value;
}

function record(value, names) {
  check(value !== null && typeof value === 'object' && !Array.isArray(value));
  const proto = Object.getPrototypeOf(value);
  check(proto === Object.prototype || proto === null);
  check(Reflect.ownKeys(value).length === names.length);
  const copy = {};
  for (const name of names) copy[name] = field(value, name);
  return copy;
}

function boundedString(value, limit) {
  return typeof value === 'string' && value.length <= limit;
}

// Copy only the expected primitive fields before any asynchronous verification.
function snapshotInvitation(value) {
  const invite = record(value, INVITE_FIELDS);
  const card = record(invite.card, CARD_FIELDS);

  check(card.v === 3 && invite.v === 4, 'Invalid invitation version');
  check(boundedString(card.network, 64) && validOrigin(card.origin));
  check(boundedString(card.url, 2048) && boundedString(card.entry, 2048));
  check(boundedString(card.config, 104) && boundedString(card.sig, 86));
  check(Number.isSafeInteger(invite.revision) && invite.revision > 0);
  check(timestamp(invite.issued) && timestamp(invite.expires));
  check(invite.expires > invite.issued);
  check(typeof invite.share === 'boolean');
  check(invite.status === 'active' || invite.status === 'revoked');
  check(boundedString(invite.sig, 86));
  check(invite.previous === null || (
    validOrigin(invite.previous) && invite.previous !== card.origin
  ));
  check(invite.previous === null
    ? invite.rotation === null
    : boundedString(invite.rotation, 86));

  invite.card = card;
  return invite;
}

function localCard(card) {
  return card.url.startsWith('http://127.0.0.1:');
}

function active(invite, now) {
  return invite.status === 'active' &&
    invite.issued <= now && now < invite.expires;
}

function sameRoutes(a, b) {
  return a.url === b.url && a.entry === b.entry && a.config === b.config;
}

function findPeer(book, origin) {
  return book.peers.find(row => row.invite.card.origin === origin);
}

function checkLimits(peers) {
  check(peers.length <= MAX_PEERS, 'Peer book is full');

  let follows = 0;
  const pending = new Map();

  for (const row of peers) {
    if (row.mode === 'follow') {
      check(++follows <= MAX_FOLLOWED, 'Follow limit exceeded');
    }

    if (row.mode === 'candidate') {
      const count = (pending.get(row.source) ?? 0) + 1;
      check(count <= MAX_PENDING, 'Pending peer limit exceeded');
      pending.set(row.source, count);
    }
  }
}

function checkRotations(book) {
  const rows = new Map(book.peers.map(row => [row.invite.card.origin, row]));
  const successors = new Map();

  for (const row of book.peers) {
    const { previous, card, revision } = row.invite;
    if (previous === null) continue;

    check(previous !== book.self.card.origin, 'Cannot rotate self');
    check(!successors.has(previous), 'Conflicting key rotation');
    successors.set(previous, card.origin);

    const old = rows.get(previous);
    check(old && old.mode === 'revoked', 'Missing retired origin');
    check(old.invite.status === 'active', 'Revoked origin cannot rotate');
    check(revision > old.invite.revision, 'Stale key rotation');
  }
}

function snapshotBook(value, now) {
  check(timestamp(now), 'Invalid current time');
  const book = record(value, ['v', 'self', 'network', 'local', 'peers']);

  check(book.v === 1 && typeof book.local === 'boolean');
  check(boundedString(book.network, 64));
  book.self = snapshotInvitation(book.self);
  check(book.network === book.self.card.network);
  check(book.local === localCard(book.self.card));

  const input = book.peers;
  check(Array.isArray(input) && input.length <= MAX_PEERS);
  check(Reflect.ownKeys(input).length === input.length + 1);

  const origins = new Set([book.self.card.origin]);
  const peers = [];

  for (let i = 0; i < input.length; i++) {
    const row = record(field(input, i), [
      'invite', 'mode', 'source', 'checked', 'ok'
    ]);

    row.invite = snapshotInvitation(row.invite);
    const { card, status } = row.invite;

    check(card.network === book.network, 'Wrong peer network');
    check(localCard(card) === book.local, 'Mixed peer transports');
    check(!origins.has(card.origin), 'Duplicate or self origin');
    origins.add(card.origin);

    check(MODES.has(row.mode), 'Invalid peer mode');
    check(row.source === 'manual' || validOrigin(row.source));
    check(timestamp(row.checked) && typeof row.ok === 'boolean');
    check(status !== 'revoked' || row.mode === 'revoked',
      'Revoked invitation cannot be enabled');

    peers.push(row);
  }

  book.peers = peers;
  checkLimits(peers);
  checkRotations(book);
  return book;
}

async function verified(invite, book, now, allowExpired) {
  return snapshotInvitation(await verifyInvitation(invite, {
    network: book.network,
    local: book.local,
    now,
    allowExpired
  }));
}

export async function createBook(self, now = Date.now()) {
  check(timestamp(now), 'Invalid current time');
  const invite = snapshotInvitation(self);
  const book = {
    v: 1,
    self: invite,
    network: invite.card.network,
    local: localCard(invite.card),
    peers: []
  };

  book.self = await verified(invite, book, now, false);
  return book;
}

export async function validateBook(value, now = Date.now()) {
  const book = snapshotBook(value, now);
  book.self = await verified(book.self, book, now, true);

  // Bound concurrent signature verification even for a full book.
  for (let i = 0; i < book.peers.length; i += 8) {
    await Promise.all(book.peers.slice(i, i + 8).map(async row => {
      row.invite = await verified(row.invite, book, now, true);
    }));
  }

  return book;
}

export async function observe(
  value,
  invitation,
  { source = 'manual', now = Date.now() } = {}
) {
  check(source === 'manual' || validOrigin(source), 'Invalid peer source');
  const incoming = snapshotInvitation(invitation);
  const book = snapshotBook(value, now);
  const origin = incoming.card.origin;

  check(origin !== book.self.card.origin, 'Cannot observe self');
  check(incoming.previous !== book.self.card.origin, 'Cannot rotate self');
  check(incoming.card.network === book.network, 'Wrong peer network');

  if (source !== 'manual') {
    const sender = findPeer(book, source);
    check(sender?.mode === 'follow' && active(sender.invite, now),
      'Source is not actively followed');
    check(incoming.share || source === origin,
      'Invitation does not permit redistribution');
  }

  const invite = await verified(incoming, book, now, false);
  const existing = findPeer(book, origin);

  if (existing) {
    const prior = existing.invite;
    check(invite.revision >= prior.revision, 'Stale invitation revision');

    if (invite.revision === prior.revision) {
      check(invite.sig === prior.sig && invite.rotation === prior.rotation,
        'Conflicting invitation revision');
      return book;
    }

    check(existing.mode !== 'revoked' && prior.status !== 'revoked',
      'Origin is permanently revoked');

    // A new rotation proof cannot attach an existing identity to another
    // lineage. Ordinary renewals may omit the original rotation proof.
    check(invite.previous === null || invite.previous === prior.previous,
      'Unexpected key rotation');

    const changed = !sameRoutes(prior.card, invite.card);
    if (invite.status === 'revoked') {
      existing.mode = 'revoked';
    } else if (changed && existing.mode === 'follow') {
      existing.mode = 'candidate';
    }

    existing.invite = invite;
    if (changed || invite.status === 'revoked') {
      existing.checked = 0;
      existing.ok = false;
    }
  } else {
    check(book.peers.length < MAX_PEERS, 'Peer book is full');

    let mode = invite.status === 'revoked' ? 'revoked' : 'candidate';

    if (invite.previous !== null) {
      const old = findPeer(book, invite.previous);
      check(old, 'Unknown previous origin');
      check(old.mode !== 'revoked' && old.invite.status === 'active',
        'Origin is permanently revoked');
      check(invite.revision > old.invite.revision, 'Stale key rotation');

      // Retain the old row as a permanent tombstone. A block follows the
      // replacement key and requires an independent operator unblock.
      if (old.mode === 'block' && mode !== 'revoked') mode = 'block';
      old.mode = 'revoked';
      old.checked = 0;
      old.ok = false;
    }

    book.peers.push({ invite, mode, source, checked: 0, ok: false });
  }

  checkLimits(book.peers);
  checkRotations(book);
  return book;
}

export function decide(value, origin, mode, now = Date.now()) {
  check(validOrigin(origin), 'Invalid peer origin');
  check(mode === 'unblock' || (MODES.has(mode) && mode !== 'revoked'),
    'Invalid operator decision');

  const book = snapshotBook(value, now);
  const row = findPeer(book, origin);
  check(row, 'Unknown peer');
  check(row.mode !== 'revoked' && row.invite.status !== 'revoked',
    'Origin is permanently revoked');

  if (mode === 'unblock') {
    check(row.mode === 'block', 'Peer is not blocked');
    row.mode = 'candidate';
  } else {
    check(row.mode !== 'block' || mode === 'block',
      'Explicit unblock required');

    if (mode === 'follow') {
      check(active(row.invite, now), 'Invitation is inactive or expired');

      const card = row.invite.card;
      for (const other of [
        book.self,
        ...book.peers
          .filter(peer => peer !== row && peer.mode === 'follow')
          .map(peer => peer.invite)
      ]) {
        const route = other.card;
        check(card.config !== route.config &&
          card.url !== route.url && card.url !== route.entry &&
          card.entry !== route.url && card.entry !== route.entry,
        'Duplicate followed route or gateway configuration');
      }
    }

    row.mode = mode;
  }

  if (row.mode !== 'follow') {
    row.checked = 0;
    row.ok = false;
  }

  checkLimits(book.peers);
  return book;
}

function eligible(book, now) {
  return book.peers
    .filter(row => row.mode === 'follow' && active(row.invite, now))
    .map(row => row.invite);
}

export function followed(value, now = Date.now()) {
  return eligible(snapshotBook(value, now), now);
}

export function introductions(value, now = Date.now()) {
  const book = snapshotBook(value, now);
  const invites = eligible(book, now).filter(invite => invite.share);

  if (book.self.share && active(book.self, now)) {
    invites.unshift(book.self);
  }

  return invites.slice(0, 16);
}
