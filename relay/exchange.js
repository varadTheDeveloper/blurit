import { isDeepStrictEqual } from 'node:util';
import { verifyInvitation } from './invitation.js';
import { validateBook, observe, followed, introductions } from './peer-book.js';
import { getJSON } from './outbound.js';

const IDENTITY = '/relay/v4/identity';
const INTRODUCTIONS = '/relay/v4/introductions';
const IDENTITY_LIMIT = 8192;
const INTRODUCTIONS_LIMIT = 131072;
const TIMEOUT = 5000;
const MAX_CARDS = 16;
const CONCURRENCY = 3;

let running = 0;
const waiting = [];

async function request(get, base, path, local) {
  if (running >= CONCURRENCY) {
    await new Promise(resolve => waiting.push(resolve));
  } else {
    running++;
  }
  try {
    return await get(base, path, {
      local,
      limit: path === IDENTITY ? IDENTITY_LIMIT : INTRODUCTIONS_LIMIT,
      timeout: TIMEOUT
    });
  } finally {
    if (waiting.length) waiting.shift()();
    else running--;
  }
}

function rowFor(book, origin) {
  return book.peers.find(row => row.invite.card.origin === origin);
}

function active(invite, now) {
  return invite.status === 'active' &&
    invite.issued <= now && now < invite.expires;
}

function sameEndpoints(a, b) {
  return a.url === b.url && a.entry === b.entry;
}

function checkEnvelope(data, network) {
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.keys(data).length !== 3 ||
      !['v', 'network', 'cards'].every(key => Object.hasOwn(data, key)) ||
      data.v !== 4 || data.network !== network ||
      !Array.isArray(data.cards) || data.cards.length > MAX_CARDS) {
    throw new Error('Invalid introductions');
  }
  return data.cards;
}

async function identity(book, expected, now, get) {
  const raw = await request(get, expected.card.url, IDENTITY, book.local);
  const invite = await verifyInvitation(raw, {
    network: book.network, local: book.local, now
  });

  const origin = expected.card.origin;
  if (!sameEndpoints(invite.card, expected.card) ||
      (invite.card.origin !== origin &&
       (invite.previous !== origin || !invite.rotation))) {
    throw new Error('Peer identity mismatch');
  }
  if (invite.revision < expected.revision ||
      (invite.revision === expected.revision &&
       !isDeepStrictEqual(invite, expected))) {
    throw new Error('Stale or conflicting peer identity');
  }
  return invite;
}

export async function confirmPeer(book, origin, {
  now = Date.now(), get = getJSON
} = {}) {
  const current = await validateBook(book, now);
  const row = rowFor(current, origin);
  if (!row || origin === current.self.card.origin ||
      row.mode === 'block' || row.mode === 'revoked' ||
      !active(row.invite, now)) {
    throw new Error('Peer is unavailable');
  }

  const invite = await identity(current, row.invite, now, get);
  if (!active(invite, now) || !isDeepStrictEqual(invite, row.invite)) {
    throw new Error('Peer invitation has changed');
  }
  return invite;
}

export async function pollPeers(book, {
  now = Date.now(), get = getJSON
} = {}) {
  let current = await validateBook(book, now);
  const targets = [...new Map(
    followed(current, now).map(invite => [invite.card.origin, invite])
  ).values()];

  // Freeze the dial list before processing any remote information.
  const results = await Promise.allSettled(
    targets.map(invite => identity(current, invite, now, get))
  );

  const publishers = [];
  for (const [index, expected] of targets.entries()) {
    const origin = expected.card.origin;
    const row = rowFor(current, origin);
    if (!row || row.mode !== 'follow' ||
        !isDeepStrictEqual(row.invite, expected)) continue;

    row.checked = now;
    row.ok = false;
    const result = results[index];
    if (result.status !== 'fulfilled') continue;

    const invite = result.value;
    try {
      if (!isDeepStrictEqual(invite, expected)) {
        current = await observe(current, invite, { source: origin, now });
      }
      const updated = rowFor(current, origin);
      if (!updated) continue;
      updated.checked = now;
      updated.ok = false;
      if (invite.card.origin !== origin || updated.mode !== 'follow' ||
          !active(invite, now) ||
          !isDeepStrictEqual(updated.invite, invite)) continue;
      publishers.push(invite);
    } catch {
      // A rejected update must not authorize further requests.
    }
  }

  const eligible = new Set(
    followed(current, now).map(invite => invite.card.origin)
  );
  const sources = publishers.filter(invite => eligible.has(invite.card.origin));
  const responses = await Promise.allSettled(sources.map(async invite => {
    const data = await request(
      get, invite.card.url, INTRODUCTIONS, current.local
    );
    return checkEnvelope(data, current.network);
  }));

  for (const [index, publisher] of sources.entries()) {
    const source = publisher.card.origin;
    const row = rowFor(current, source);
    if (!row || row.mode !== 'follow' ||
        !isDeepStrictEqual(row.invite, publisher)) continue;

    const result = responses[index];
    row.checked = now;
    row.ok = result.status === 'fulfilled';
    if (!row.ok) continue;

    const seen = new Set();
    for (const invite of result.value) {
      try {
        if (invite?.share !== true || invite.status !== 'active') continue;
        const origin = invite.card?.origin;
        if (typeof origin !== 'string' || origin === source ||
            origin === current.self.card.origin || seen.has(origin)) continue;

        const known = rowFor(current, origin);
        if (known && isDeepStrictEqual(known.invite, invite)) {
          seen.add(origin);
          continue;
        }
        current = await observe(current, invite, { source, now });
        seen.add(origin);
      } catch {
        // Invalid introductions do not suppress other cards.
      }
    }
  }

  return current;
}

export function mountExchange(app, readBook) {
  function route(path, limit, build) {
    app.get(path, async (req, res) => {
      res.set({
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      try {
        const book = await readBook();
        const now = Date.now();
        if (book.self.issued > now || now >= book.self.expires) {
          return res.status(404).end();
        }
        const body = JSON.stringify(build(book, now));
        if (Buffer.byteLength(body) > limit) {
          return res.status(503).end();
        }
        res.type('application/json').end(body);
      } catch {
        res.status(503).end();
      }
    });
  }

  route(IDENTITY, IDENTITY_LIMIT, book => book.self);
  route(INTRODUCTIONS, INTRODUCTIONS_LIMIT, (book, now) => ({
    v: 4,
    network: book.network,
    cards: book.self.status === 'active'
      ? introductions(book, now)
          .filter(invite => invite.share === true && active(invite, now))
          .slice(0, MAX_CARDS)
      : []
  }));
}
