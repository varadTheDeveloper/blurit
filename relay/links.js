import express from 'express';
import { Resolver } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { openFromCards } from './open-network.js';
import { getJSON, isPublicIPv4 } from './outbound.js';

const PATH = '/relay/v3/link';
const PUBLISHER = 'https://publisher.blurit.space';
const PUBLISHER_PIN = '8VwPFEkY1mQEV61xy_fsqSpgc-OiR7MwYC8E-asAmzg';

const RENEW = 2 * 60_000;
const LEASE = 12 * 60_000;
const MAX_CARDS = 16;
const MAX_PENDING = 4;
const WINDOW = 60_000;
const GLOBAL_LIMIT = 60;
const IP_LIMIT = 6;
const BODY_TIMEOUT = 10_000;
const OUTBOUND = Object.freeze({ limit: 4096, timeout: 5000 });

const DOMAIN = /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)$/;
const SPECIAL = /(?:^|\.)(?:localhost|local|internal|invalid|test|example|onion|arpa|home|lan|alt|example\.(?:com|net|org))$/;

function check(ok) {
  if (!ok) throw new Error('Invalid publisher link');
}

function hostname(base) {
  check(typeof base === 'string' && base.length <= 261);
  const match = DOMAIN.exec(base);
  check(match && match[0] === base && match[1].length <= 253);
  check(!SPECIAL.test(match[1]) && new URL(base).origin === base);
  return match[1];
}

function loopback(address) {
  if (address === '::1') return true;
  if (typeof address !== 'string') return false;
  const ip = address.startsWith('::ffff:') ? address.slice(7) : address;
  return isIPv4(ip) && ip.startsWith('127.');
}

function fail(res, status, error) {
  if (!res.headersSent && !res.destroyed) {
    res.status(status).json({ error });
  }
}

function limiter(globalLimit, ipLimit) {
  let start = -Infinity;
  let count = 0;
  const ips = new Map();

  return (ip, now) => {
    if (now < start || now - start >= WINDOW) {
      start = now;
      count = 0;
      ips.clear();
    }

    if (count >= globalLimit) return false;
    const used = ips.get(ip) ?? 0;
    if (used >= ipLimit) return false;

    count++;
    ips.set(ip, used + 1);
    return true;
  };
}

export function createLinks({
  doc,
  origin,
  seed,
  accept,
  blocked = [],
  onChange,
  transport = getJSON,
  clock = Date.now
}) {
  check(doc?.v === 3 && Array.isArray(doc.cards));
  check(doc.cards.length >= 1 && doc.cards.length <= MAX_CARDS);
  check(typeof accept === 'boolean');
  check(typeof onChange === 'function');
  check(typeof transport === 'function' && typeof clock === 'function');

  const fixed = Object.freeze([...doc.cards]);
  const self = fixed.find(card => card.origin === origin);
  check(self && self.network === doc.network);

  for (const card of fixed) {
    hostname(card.url);
    hostname(card.entry);
  }

  seed = seed || null;
  if (seed) {
    hostname(seed);
    check(!fixed.some(card => card.url === seed || card.entry === seed));
  }

  const denied = new Set(blocked);
  const deniedHosts = new Set();
  const deniedIPs = new Set();

  for (const value of denied) {
    check(typeof value === 'string');
    if (isIPv4(value)) {
      deniedIPs.add(value);
    } else {
      deniedHosts.add(value.toLowerCase().replace(/\.$/, ''));
    }
  }

  const members = new Map();
  const pendingIPs = new Set();
  const allowPost = limiter(GLOBAL_LIMIT, IP_LIMIT);
  const allowGet = limiter(600, 60);
  const parse = express.json({ limit: '4kb', inflate: false, strict: true });

  let seedCard = null;
  let nextAttempt = 0;
  let running = false;
  let pending = 0;
  let revision = 0;
  let lastAttempt = 'idle';

  function peers() {
    return Array.from(members.values(), member => member.card);
  }

  function recordSync(card) {
    const member = members.get(card.origin);
    // Ignore a late reply after a lease was replaced.
    if (member?.card === card) member.lastSync = clock();
  }

  function status() {
    const now = clock();
    const active = [...members.values()].filter(member => member.expires > now);
    const targets = seed ? active.filter(member => member.card.url === seed) : active;
    const connected = targets.length > 0;
    const synced = connected && targets.every(({lastSync}) =>
      lastSync <= now && now - lastSync < 120_000);

    return {
      connected,
      synced,
      peers: active.length,
      state: connected ? 'connected'
        : running ? 'connecting'
        : seed ? (lastAttempt === 'connected' ? 'unavailable' : lastAttempt)
        : accept ? 'listening'
        : 'disabled'
    };
  }

  function allowedBase(base) {
    const host = hostname(base);
    check(!denied.has(base) && !deniedHosts.has(host));
    return host;
  }

  function allowedCard(card) {
    check(card?.v === 3 && card.network === doc.network);
    check(typeof card.origin === 'string' && card.origin !== origin);
    check(!denied.has(card.origin));

    allowedBase(card.url);
    allowedBase(card.entry);
    check(card.url !== card.entry);

    if (card.url === PUBLISHER) check(card.origin === PUBLISHER_PIN);
    if (card.origin === PUBLISHER_PIN) check(card.url === PUBLISHER);
    check(card.entry !== PUBLISHER);

    if (seedCard) {
      if (card.origin === seedCard.origin || card.url === seed) {
        check(isDeepStrictEqual(card, seedCard));
      }
      check(card.entry !== seed);
    } else if (seed) {
      check(card.entry !== seed);
    }
  }

  // Recheck all mutable constraints immediately before network calls and commits.
  function compatible(card, ip) {
    allowedCard(card);

    if (ip !== undefined) {
      check(isPublicIPv4(ip) && !deniedIPs.has(ip));
    }

    const existing = members.get(card.origin);
    if (existing) {
      check(isDeepStrictEqual(existing.card, card));
      if (ip !== undefined && existing.ip !== undefined) {
        check(existing.ip === ip);
      }
    } else {
      check(fixed.length + members.size < MAX_CARDS);
    }

    function distinct(other) {
      check(other.origin !== card.origin);
      check(other.config !== card.config);
      check(other.url !== card.url && other.url !== card.entry);
      check(other.entry !== card.url && other.entry !== card.entry);
    }

    for (const other of fixed) distinct(other);

    for (const member of members.values()) {
      if (member === existing) continue;
      if (ip !== undefined) check(member.ip !== ip);
      distinct(member.card);
    }

    return existing;
  }

  async function verify(card, ip) {
    compatible(card, ip);

    const cards = [
      ...fixed,
      ...peers().filter(other => other.origin !== card.origin),
      card
    ];

    const { directory } = await openFromCards(cards, clock());
    const verified = directory.cards.at(-1);
    compatible(verified, ip);
    return verified;
  }

  function notify() {
    onChange(Object.freeze([...fixed, ...peers()]));
  }

  function remember(card, ip) {
    const existing = compatible(card, ip);
    const expires = clock() + LEASE;

    if (existing) {
      existing.expires = expires;
      if (ip !== undefined) existing.ip = ip;
      return;
    }

    members.set(card.origin, { card, ip, expires });
    revision++;

    try {
      notify();
    } catch (error) {
      members.delete(card.origin);
      revision++;
      throw error;
    }
  }

  function expire(now) {
    const expired = [];

    for (const [key, member] of members) {
      if (member.expires <= now) expired.push([key, member]);
    }

    if (!expired.length) return;

    for (const [key] of expired) members.delete(key);
    revision++;

    try {
      notify();
    } catch (error) {
      for (const [key, member] of expired) members.set(key, member);
      revision++;
      throw error;
    }
  }

  // Bind seed requests to an allowed address when IP exclusions are configured.
  // The transport independently validates DNS and enforces expectedIP.
  async function seedOptions() {
    const host = allowedBase(seed);
    if (!deniedIPs.size) return OUTBOUND;

    const resolver = new Resolver({ timeout: 2000, tries: 2 });
    const addresses = await resolver.resolve4(host);

    check(addresses.length > 0);
    check(addresses.every(ip => isPublicIPv4(ip) && !deniedIPs.has(ip)));

    return { ...OUTBOUND, expectedIP: addresses[0] };
  }

  async function joinSeed() {
    allowedBase(seed);
    if (seed === PUBLISHER) check(!denied.has(PUBLISHER_PIN));
    if (seedCard) compatible(seedCard);

    const options = await seedOptions();
    allowedBase(seed);
    if (seedCard) compatible(seedCard);

    const remote = await transport(seed, PATH, options);
    check(remote?.v === 1 && remote.accept === true);
    check(remote.card?.url === seed);

    const card = await verify(remote.card);
    compatible(card);

    const result = await transport(seed, PATH, {
      ...options,
      post: { card: self, target: card.origin }
    });

    check(result?.ok === true && result.origin === card.origin);
    compatible(card);

    const previous = seedCard;
    seedCard = card;

    try {
      remember(card);
    } catch (error) {
      seedCard = previous;
      throw error;
    }
  }

  async function tick() {
    const now = clock();
    expire(now);

    if (!seed || running || now < nextAttempt) return;

    running = true;
    nextAttempt = now + RENEW;

    try {
      await joinSeed();
      lastAttempt = 'connected';
    } catch {
      lastAttempt = 'unavailable';
      // During install HTTPS may still be obtaining the first certificate.
      if (!seedCard) nextAttempt = clock() + 30_000;
    } finally {
      running = false;
    }
  }

  async function receive(body, ip, res) {
    check(body && typeof body === 'object' && !Array.isArray(body));
    check(Object.keys(body).length === 2);
    check(Object.hasOwn(body, 'card') && Object.hasOwn(body, 'target'));
    check(body.target === origin);

    const card = await verify(body.card, ip);
    check(!res.destroyed);
    compatible(card, ip);

    const before = revision;
    const remote = await transport(card.url, PATH, {
      ...OUTBOUND,
      expectedIP: ip
    });

    check(!res.destroyed);
    check(remote?.v === 1 && remote.seed === self.url);
    check(isDeepStrictEqual(remote.card, card));

    compatible(card, ip);

    if (before !== revision) {
      await verify(card, ip);
      check(!res.destroyed);
      compatible(card, ip);
    }

    remember(card, ip);
    res.json({ ok: true, origin });
  }

  function inbound(req, res) {
    if (!loopback(req.socket.remoteAddress)) {
      return fail(res, 403, 'Forbidden');
    }

    const ip = req.get('X-Blurit-Address');
    if (!isPublicIPv4(ip) || deniedIPs.has(ip)) {
      return fail(res, 403, 'Forbidden');
    }

    if (!allowPost(ip, clock())) {
      return fail(res, 429, 'Rate limited');
    }

    if (pending >= MAX_PENDING || pendingIPs.has(ip)) {
      return fail(res, 503, 'Busy');
    }

    if (!req.is('application/json')) {
      return fail(res, 415, 'Expected JSON');
    }

    pending++;
    pendingIPs.add(ip);

    let released = false;
    let reading = true;

    function release() {
      if (released) return;
      released = true;
      clearTimeout(timer);
      res.off('close', closed);
      pending--;
      pendingIPs.delete(ip);
    }

    function closed() {
      if (reading) release();
    }

    const timer = setTimeout(() => {
      if (!reading || released) return;
      release();
      req.destroy();
    }, BODY_TIMEOUT);

    timer.unref();
    res.once('close', closed);

    try {
      parse(req, res, error => {
        if (released) return;
        reading = false;
        clearTimeout(timer);

        if (error) {
          release();
          if (error.type === 'entity.too.large') {
            return fail(res, 413, 'Body too large');
          }
          if (error.status === 415) {
            return fail(res, 415, 'Unsupported media type');
          }
          return fail(res, 400, 'Invalid request');
        }

        receive(req.body, ip, res)
          .catch(() => fail(res, 403, 'Link rejected'))
          .finally(release);
      });
    } catch {
      release();
      fail(res, 400, 'Invalid request');
    }
  }

  function mount(app) {
    app.get(PATH, (req, res) => {
      const address = req.socket.remoteAddress;
      const forwarded = loopback(address) && req.get('X-Blurit-Address');
      const ip = isPublicIPv4(forwarded) ? forwarded : address;

      if (deniedIPs.has(ip)) return fail(res, 403, 'Forbidden');
      if (!allowGet(ip, clock())) return fail(res, 429, 'Rate limited');

      res.set('Cache-Control', 'no-store');
      res.json({ v: 1, card: self, accept, seed });
    });

    if (accept) app.post(PATH, inbound);
  }

  return { mount, tick, peers, status, recordSync };
}
