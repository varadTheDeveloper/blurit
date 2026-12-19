import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { verifyEvent, TTL, peerBaseUrl } from './protocol.js';

import {merkleRoot} from './merkle.js';
const MAX_EVENTS = 1000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_AGE = 120_000;
const TIMEOUT = 6000;
const SNAPSHOT_FIELDS = ['v', 'network', 'origin', 'revision', 'issued', 'events', 'sig'];
const EVENT_FIELDS = ['v', 'origin', 'id', 'nonce', 'seq', 'kind', 'created', 'text', 'sig'];

function check(condition, message) {
  if (!condition) throw new Error(`Invalid snapshot: ${message}`);
}

function exact(obj, fields) {
  check(obj !== null && typeof obj === 'object' && !Array.isArray(obj)
    && Object.keys(obj).length === fields.length
    && fields.every(key => Object.hasOwn(obj, key)), 'unexpected fields');
}

function integer(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function decode(value, size) {
  check(typeof value === 'string' && value.length === Math.ceil(size * 4 / 3)
    && /^[A-Za-z0-9_-]+$/.test(value), 'invalid base64url');
  const bytes = Buffer.from(value, 'base64url');
  check(bytes.length === size && bytes.toString('base64url') === value,
    'noncanonical base64url');
  return bytes;
}

function publicKey(origin) {
  decode(origin, 32);
  return createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: origin },
    format: 'jwk',
  });
}

function payload({ network, origin, revision, issued, events }) {
  return Buffer.from(JSON.stringify([
    'reblurit/snapshot/2', network, origin, revision, issued,
    events.length, merkleRoot(events),
  ]), 'utf8');
}

function validateBody(doc) {
  check(doc.v === 2, 'unsupported version');
  check(typeof doc.network === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(doc.network),
    'invalid network');
  check(integer(doc.revision) && integer(doc.issued), 'invalid revision or timestamp');
  check(Array.isArray(doc.events) && doc.events.length <= MAX_EVENTS, 'invalid event count');

  const ids = new Set();
  let previous = 0;
  for (const event of doc.events) {
    exact(event, EVENT_FIELDS);
    check(event.v === 1 && event.origin === doc.origin, 'event origin or version');
    check(event.kind === 'post' || event.kind === 'remove', 'event kind');
    check(typeof event.id === 'string' && event.id.length > 0 && !ids.has(event.id),
      'invalid or duplicate id');
    check(integer(event.seq) && event.seq > previous && event.seq <= doc.revision,
      'invalid event sequence');
    check(integer(event.created) && event.created <= doc.issued
      && doc.issued - event.created < TTL, 'event outside lifetime');
    decode(event.sig, 64);
    ids.add(event.id);
    previous = event.seq;
  }
}

function validateEvents(doc) {
  for (const event of doc.events) verifyEvent(event, doc.origin, doc.issued);
}

export function signSnapshot({ network, origin, revision, events, pem, now = Date.now() }) {
  check(typeof pem === 'string' && pem.trimStart().startsWith('-----BEGIN PRIVATE KEY-----'),
    'expected PKCS8 PEM');
  const key = createPrivateKey({ key: pem, format: 'pem', type: 'pkcs8' });
  check(key.asymmetricKeyType === 'ed25519', 'expected Ed25519 key');
  check(createPublicKey(key).export({ format: 'jwk' }).x === origin, 'signing key mismatch');

  const doc = { v: 2, network, origin, revision, issued: now, events };
  validateBody(doc);
  validateEvents(doc);
  doc.sig = sign(null, payload(doc), key).toString('base64url');
  return doc;
}

export function verifySnapshot(doc, { network, origin, now = Date.now() }) {
  exact(doc, SNAPSHOT_FIELDS);
  check(doc.network === network && doc.origin === origin, 'network or origin mismatch');
  check(integer(now) && integer(doc.issued) && doc.issued <= now
    && now - doc.issued < MAX_AGE, 'stale or future timestamp');
  const key = publicKey(origin);
  const signature = decode(doc.sig, 64);
  validateBody(doc);
  check(verify(null, payload(doc), key, signature), 'bad signature');
  validateEvents(doc);
  return doc;
}

export async function fetchSnapshot(url, { network, origin, now = Date.now }) {
  decode(origin, 32);
  const endpoint = new URL(`/relay/v2/snapshot/${origin}`, peerBaseUrl(url));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Snapshot timeout')), TIMEOUT);
  try {
    const response = await fetch(endpoint, {
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    check(response.status === 200 && response.body, 'unexpected HTTP response');
    const length = response.headers.get('content-length');
    check(length === null || (/^\d+$/.test(length) && Number(length) <= MAX_BYTES),
      'invalid or excessive content length');

    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      check(total <= MAX_BYTES, 'response exceeds 4 MiB');
      chunks.push(chunk);
    }
    const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
    return verifySnapshot(JSON.parse(json), { network, origin, now: now() });
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function chooseSnapshot(current, candidate) {
  if (current == null) return candidate;
  check(candidate.network === current.network && candidate.origin === current.origin,
    'incompatible snapshot');
  check(candidate.revision >= current.revision, 'revision rollback');
  check(candidate.issued >= current.issued, 'timestamp rollback');

  const previous = new Map(current.events.map(event => [event.id, event]));
  for (const event of candidate.events) {
    const old = previous.get(event.id);
    if (!old) {
      check(event.seq > current.revision, 'historical event insertion');
      continue;
    }
    previous.delete(event.id);
    if (EVENT_FIELDS.every(field => event[field] === old[field])) continue;
    check(old.kind === 'post' && event.kind === 'remove', 'event modification or resurrection');
    check(event.seq > current.revision, 'removal sequence equivocation');
  }

  for (const event of previous.values()) {
    check(candidate.issued - event.created >= TTL, 'unexpired event omitted');
  }
  return candidate;
}
