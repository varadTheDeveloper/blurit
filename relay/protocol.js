import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto';
import { isIPv4 } from 'node:net';

export const TTL = 172800000;

const PAGE_LIMIT = 100;
const MAX_PAGES = 10;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT = 8000;

const EVENT_FIELDS = [
  'v',
  'origin',
  'id',
  'nonce',
  'seq',
  'kind',
  'created',
  'text',
  'sig',
];

const PAGE_FIELDS = ['v', 'origin', 'events'];

const ORIGIN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/;
const ID_PATTERN = /^[0-9a-f]{64}$/;
const NONCE_PATTERN = /^[0-9a-f]{32}$/;
const LINK_PATTERN = /(https?:\/\/|www\.)\S+/i;

// RFC 8410 SubjectPublicKeyInfo prefix for a raw 32-byte Ed25519 key.
const ED25519_SPKI_PREFIX = Buffer.from(
  '302a300506032b6570032100',
  'hex',
);

function check(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

// Require exactly the specified own data properties. This also excludes
// arrays, inherited fields, accessors and unexpected symbol properties.
function checkFields(value, fields, label) {
  check(
    value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value),
    `Invalid ${label}`,
  );

  const prototype = Object.getPrototypeOf(value);

  check(
    prototype === Object.prototype || prototype === null,
    `Invalid ${label} prototype`,
  );

  check(
    Reflect.ownKeys(value).length === fields.length,
    `Unexpected ${label} fields`,
  );

  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);

    check(
      descriptor !== undefined &&
        descriptor.enumerable &&
        Object.hasOwn(descriptor, 'value'),
      `Invalid ${label} field ${field}`,
    );
  }
}

// Node's base64url decoder accepts several noncanonical encodings.
// Round-tripping enforces the exact unpadded wire representation.
function canonicalBase64url(value, pattern, bytes) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    return false;
  }

  const decoded = Buffer.from(value, 'base64url');

  return (
    decoded.length === bytes &&
    decoded.toString('base64url') === value
  );
}

export function validOrigin(origin) {
  return canonicalBase64url(origin, ORIGIN_PATTERN, 32);
}

function publicKeyFor(origin) {
  check(validOrigin(origin), 'Invalid origin');

  return createPublicKey({
    key: Buffer.concat([
      ED25519_SPKI_PREFIX,
      Buffer.from(origin, 'base64url'),
    ]),
    format: 'der',
    type: 'spki',
  });
}

function checkSequence(seq) {
  check(
    Number.isSafeInteger(seq) && seq > 0,
    'Invalid revision number',
  );
}

function checkTimestamp(value, label) {
  check(
    Number.isSafeInteger(value) && value >= 0,
    `Invalid ${label}`,
  );
}

export function normalizeText(text) {
  check(typeof text === 'string', 'Text must be a string');

  const normalized = text.trim();

  check(normalized.length > 0, 'Text cannot be empty');
  check(normalized.length <= 500, 'Text exceeds 500 UTF-16 units');
  check(!normalized.includes('\0'), 'Text contains NUL');
  check(normalized.isWellFormed(), 'Text contains unpaired surrogates');
  check(!LINK_PATTERN.test(normalized), 'Text contains a link');

  return normalized;
}

function eventId(origin, created, nonce) {
  return createHash('sha256')
    .update(
      JSON.stringify(['reblurit/id/1', origin, created, nonce]),
      'utf8',
    )
    .digest('hex');
}

// Arrays give the signature payload a fixed order independent of the
// property order used by the JSON transport.
function signingPayload(event) {
  return Buffer.from(
    JSON.stringify([
      'reblurit/event/1',
      event.origin,
      event.id,
      event.nonce,
      event.seq,
      event.kind,
      event.created,
      event.text,
    ]),
    'utf8',
  );
}

export function generateKey() {
  const { privateKey } = generateKeyPairSync('ed25519');

  return privateKey.export({
    type: 'pkcs8',
    format: 'pem',
  });
}

export function identity(pem) {
  check(typeof pem === 'string', 'Expected a PEM private key');

  const privateKey = createPrivateKey({
    key: pem,
    format: 'pem',
  });

  check(
    privateKey.asymmetricKeyType === 'ed25519',
    'Expected an Ed25519 private key',
  );

  const publicKey = createPublicKey(privateKey);
  const origin = publicKey.export({ format: 'jwk' }).x;

  check(validOrigin(origin), 'Invalid Ed25519 public key');

  function signedEvent(id, nonce, seq, kind, created, text) {
    const event = {
      v: 1,
      origin,
      id,
      nonce,
      seq,
      kind,
      created,
      text,
      sig: '',
    };

    event.sig = sign(
      null,
      signingPayload(event),
      privateKey,
    ).toString('base64url');

    return event;
  }

  // The persistent store allocates revisions atomically so they remain
  // unique and increasing across concurrent requests and restarts.
  function post(text, created, seq) {
    checkTimestamp(created, 'creation timestamp');
    checkSequence(seq);

    const normalized = normalizeText(text);
    const nonce = randomBytes(16).toString('hex');
    const id = eventId(origin, created, nonce);

    return signedEvent(id, nonce, seq, 'post', created, normalized);
  }

  function remove(oldEvent, seq) {
    checkSequence(seq);
    checkFields(oldEvent, EVENT_FIELDS, 'event');

    // Authenticate the original post against this server's own key.
    // Its creation time is used here solely for structural and signature
    // validation. Import-time expiry is enforced by verifyEvent and pull.
    verifyWithKey(oldEvent, origin, oldEvent.created, publicKey);

    check(oldEvent.kind === 'post', 'Expected an original post');
    check(
      seq > oldEvent.seq,
      'Removal revision must follow the original post',
    );

    return signedEvent(
      oldEvent.id,
      oldEvent.nonce,
      seq,
      'remove',
      oldEvent.created,
      '',
    );
  }

  return { origin, post, remove };
}

function verifyWithKey(event, origin, now, publicKey) {
  checkFields(event, EVENT_FIELDS, 'event');

  check(event.v === 1, 'Unsupported event version');
  check(event.origin === origin, 'Unexpected event origin');

  check(
    typeof event.id === 'string' && ID_PATTERN.test(event.id),
    'Invalid event ID',
  );

  check(
    typeof event.nonce === 'string' &&
      NONCE_PATTERN.test(event.nonce),
    'Invalid event nonce',
  );

  checkSequence(event.seq);

  check(
    event.kind === 'post' || event.kind === 'remove',
    'Invalid event kind',
  );

  checkTimestamp(event.created, 'creation timestamp');
  checkTimestamp(now, 'current timestamp');

  check(event.created <= now, 'Event is from the future');
  check(now - event.created < TTL, 'Event has expired');

  if (event.kind === 'post') {
    check(
      normalizeText(event.text) === event.text,
      'Post text must already be trimmed',
    );
  } else {
    check(event.text === '', 'Removal text must be empty');
  }

  check(
    event.id === eventId(origin, event.created, event.nonce),
    'Event ID does not match its origin, timestamp and nonce',
  );

  check(
    canonicalBase64url(event.sig, SIGNATURE_PATTERN, 64),
    'Invalid signature encoding',
  );

  check(
    verify(
      null,
      signingPayload(event),
      publicKey,
      Buffer.from(event.sig, 'base64url'),
    ),
    'Invalid event signature',
  );

  return event;
}

export function verifyEvent(event, origin, now) {
  return verifyWithKey(event, origin, now, publicKeyFor(origin));
}

export function peerBaseUrl(value) {
  check(typeof value === 'string', 'Peer URL must be a string');

  // Inspect the original spelling before URL parsing can normalize
  // dot segments, backslashes, numeric host aliases or empty credentials.
  const match = /^(https?):\/\/([^/?#\\@\s]+)\/?$/i.exec(value);

  check(
    match !== null &&
      match[0] === value &&
      !/[\u0000-\u001f\u007f]/.test(value),
    'Invalid peer base URL',
  );

  const url = new URL(value);

  check(
    (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.hostname !== '' &&
      url.username === '' &&
      url.password === '' &&
      url.pathname === '/' &&
      url.search === '' &&
      url.hash === '',
    'Invalid peer base URL',
  );

  if (url.protocol === 'http:') {
    const authority = match[2];

    // Plain HTTP is restricted to literal loopback addresses. Hostnames
    // such as localhost and alternate numeric IPv4 spellings are excluded.
    const ipv4 = /^([^:]+)(?::[0-9]+)?$/.exec(authority);
    const ipv6 = /^\[([0-9a-f:]+)\](?::[0-9]+)?$/i.exec(authority);

    const loopbackIPv4 =
      ipv4 !== null &&
      isIPv4(ipv4[1]) &&
      ipv4[1].startsWith('127.') &&
      url.hostname === ipv4[1];

    const loopbackIPv6 =
      ipv6 !== null && url.hostname === '[::1]';

    check(
      loopbackIPv4 || loopbackIPv6,
      'HTTP requires a literal loopback address',
    );
  }

  return url;
}

async function readJsonResponse(response, signal) {
  check(response.status === 200, `Unexpected HTTP status ${response.status}`);

  const contentType = response.headers.get('content-type');
  const mediaType = contentType?.split(';', 1)[0].trim().toLowerCase();

  check(mediaType === 'application/json', 'Expected application/json');

  const contentLength = response.headers.get('content-length');

  if (contentLength !== null) {
    check(
      /^[0-9]+$/.test(contentLength) &&
        Number(contentLength) <= MAX_RESPONSE_BYTES,
      'Invalid or oversized response',
    );
  }

  check(response.body !== null, 'Missing response body');

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let complete = false;

  try {
    while (true) {
      signal.throwIfAborted();

      const { done, value } = await reader.read();

      signal.throwIfAborted();

      if (done) {
        complete = true;
        break;
      }

      // Count actual streamed bytes, including decompressed response
      // data, even when Content-Length is absent or inaccurate.
      total += value.byteLength;

      check(total <= MAX_RESPONSE_BYTES, 'Response exceeds 1 MiB');

      chunks.push(value);
    }
  } finally {
    if (!complete) {
      void reader.cancel().catch(() => {});
    }

    reader.releaseLock();
  }

  const bytes = Buffer.concat(chunks, total);
  const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);

  signal.throwIfAborted();

  const page = JSON.parse(json);

  signal.throwIfAborted();

  return page;
}

async function requestPage(baseUrl, after) {
  const url = new URL('/relay/v1/changes', baseUrl);

  url.searchParams.set('after', String(after));
  url.searchParams.set('limit', String(PAGE_LIMIT));

  // A single deadline covers connection establishment, response headers
  // and the complete streamed body.
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT);

  const response = await fetch(url, {
    method: 'GET',
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    headers: {
      Accept: 'application/json',
    },
    signal,
  });

  try {
    return await readJsonResponse(response, signal);
  } finally {
    if (response.body && !response.body.locked) {
      void response.body.cancel().catch(() => {});
    }
  }
}

function verifyPage(page, origin, after, now, publicKey) {
  checkFields(page, PAGE_FIELDS, 'page');

  check(page.v === 1, 'Unsupported page version');
  check(page.origin === origin, 'Unexpected page origin');
  check(Array.isArray(page.events), 'Invalid events array');
  check(page.events.length <= PAGE_LIMIT, 'Too many events');

  let previous = after;
  const seen = new Set();

  // Validate the entire page before allowing any persistent changes.
  // Binding every event to the configured peer prevents forwarding.
  for (const event of page.events) {
    verifyWithKey(event, origin, now, publicKey);
    check(!seen.has(event.id), 'Repeated ID in page');
    seen.add(event.id);

    check(
      event.seq > previous,
      'Event revisions must be strictly increasing after the cursor',
    );

    previous = event.seq;
  }

  return page.events;
}

export async function pull({ url, origin }, store, now = Date.now) {
  const baseUrl = peerBaseUrl(url);
  const publicKey = publicKeyFor(origin);

  check(typeof now === 'function', 'Expected a clock function');

  let after = await store.cursor(origin);

  check(
    Number.isSafeInteger(after) && after >= 0,
    'Invalid persisted cursor',
  );

  let applied = 0;

  for (let index = 0; index < MAX_PAGES; index++) {
    const page = await requestPage(baseUrl, after);
    const timestamp = now();

    checkTimestamp(timestamp, 'current timestamp');

    const events = verifyPage(
      page,
      origin,
      after,
      timestamp,
      publicKey,
    );

    const count = events.length;

    if (count === 0) {
      break;
    }

    const next = events[count - 1].seq;

    // The store must atomically compare the cursor, apply the page and
    // advance the cursor. It must retain signed removals until expiry
    // and never let a post resurrect an ID with a removal tombstone.
    const accepted = await store.apply(origin, after, events, timestamp);

    if (accepted === false) {
      break;
    }

    check(accepted === true, 'Invalid store.apply result');

    applied += count;
    after = next;

    if (count < PAGE_LIMIT) {
      break;
    }
  }

  return applied;
}
