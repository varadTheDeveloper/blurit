// Post records. Runs unchanged in Node and in browsers.
//
// A post belongs to a one-time key made by its author and to nobody else. It
// names no server. Anyone can check it, any node can carry it, and only the
// holder of the one-time key can withdraw it.
import { ED25519_TORSION_SUBGROUP, ed25519 } from '@noble/curves/ed25519.js';
import { argon2id } from '@noble/hashes/argon2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';

export { randomBytes, sha256 };
export const TTL = 48 * 3600_000;
export const BUCKET = 10 * 60_000;
export const WORK = 6;
export const MAX_TEXT = 500;

const LINK = /(https?:\/\/|www\.)\S+/i;
// Control, bidi and zero-width characters can carry an invisible watermark that
// identifies whoever copied a text. U+200C and U+200D stay: several scripts and
// emoji need them.
const HIDDEN = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff0-\uffff\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/gu;

export function check(ok, message = 'Invalid record') {
  if (!ok) throw new Error(message);
}

// Yields to other work. Browsers slow down timers in background tabs to one per
// second, which would stretch the proof of work from a second to minutes.
export const pause = () => new Promise(resolve => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => { port1.close(); resolve(); };
  port2.postMessage(0);
});

export function exact(value, fields) {
  check(value !== null && typeof value === 'object' && !Array.isArray(value));
  check(Object.keys(value).length === fields.length &&
    fields.every(f => Object.hasOwn(value, f)), 'Unexpected fields');
}

export function encode(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 4096)
    text += String.fromCharCode(...bytes.subarray(i, i + 4096));
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function decode(value, size) {
  check(typeof value === 'string' && value.length === Math.ceil(size * 4 / 3) &&
    /^[A-Za-z0-9_-]+$/.test(value), 'Invalid encoding');
  const bytes = Uint8Array.from(
    atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
  // Reject alternate spellings of the same bytes.
  check(bytes.length === size && encode(bytes) === value, 'Invalid encoding');
  return bytes;
}

// Every hash and signature input starts with its own label, so a value made for
// one purpose can never be replayed as another.
export const message = (...parts) => utf8ToBytes(JSON.stringify(parts));
export const publicKey = secret => encode(ed25519.getPublicKey(secret));

// Node has fast built-in cryptography, which small servers need. Browsers run
// the JavaScript version. Tests compare the two, since both must always agree.
export const builtin = globalThis.process?.getBuiltinModule?.('node:crypto');
const PRIVATE = hexToBytes('302e020100300506032b657004220420');
const PUBLIC = hexToBytes('302a300506032b6570032100');
const yOf = bytes => { const y = bytes.slice(); y[31] &= 0x7f; return encode(y); };
const SMALL_ORDER = new Set(ED25519_TORSION_SUBGROUP.map(hex => yOf(hexToBytes(hex))));
// The strict rules of the JavaScript version, which OpenSSL does not apply.
const weakKey = key => SMALL_ORDER.has(yOf(key)) ||
  (key[0] >= 0xed && (key[31] & 0x7f) === 0x7f && key.subarray(1, 31).every(b => b === 0xff));

export function signBytes(secret, bytes, node = builtin) {
  if (!node) return ed25519.sign(bytes, secret);
  const key = node.createPrivateKey({ key: concatBytes(PRIVATE, secret), format: 'der', type: 'pkcs8' });
  return new Uint8Array(node.sign(null, bytes, key));
}
export function verifyBytes(sig, bytes, key, node = builtin) {
  try {
    if (!node) return ed25519.verify(sig, bytes, key, { zip215: false });
    return !weakKey(key) && node.verify(null, bytes,
      { key: concatBytes(PUBLIC, key), format: 'der', type: 'spki' }, sig);
  } catch { return false; }
}
export const sign = (secret, ...parts) => encode(signBytes(secret, message(...parts)));

export function verified(key, sig, ...parts) {
  try {
    return verifyBytes(decode(sig, 64), message(...parts), decode(key, 32));
  } catch { return false; }
}

export function networkName(value) {
  check(typeof value === 'string' && value.length <= 64 &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value), 'Invalid network name');
  return value;
}

export function clean(text) {
  check(typeof text === 'string' && text.length <= 5000, 'Invalid text');
  const out = text.replace(/\r\n?/g, '\n').replaceAll('\t', ' ').replace(HIDDEN, '').normalize('NFC')
    .replace(/[^\S\n]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  check(out.length > 0, 'Write something first');
  check(out.length <= MAX_TEXT, 'Text is longer than 500 characters');
  check(out.isWellFormed(), 'Text contains broken characters');
  check(!LINK.test(out), 'Links are not allowed');
  return out;
}

// Details that point to a person. A hint for the author, never a block: it runs
// only on the author's device, and no node ever learns that it appeared.
export function personal(text) {
  const found = [];
  if (/[^\s@]+@[^\s@]+\.[^\s@]{2,}/.test(text)) found.push('an email address');
  if ((text.match(/\+?\d[\d\s().-]{7,}\d/g) ?? []).some(n => n.replace(/\D/g, '').length >= 9))
    found.push('a phone or account number');
  if (/(?:^|\s)@[\w.]{3,}/.test(text)) found.push('a username');
  if (/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(text)) found.push('an IP address');
  if (/\b(?:my name is|my (?:school|college|office|address|boss) is|i live (?:in|at|on|near)|i work (?:at|for)|i study (?:at|in))\b/i.test(text))
    found.push('a detail about your life');
  return found;
}

const digestOf = ({ salt, re, text }) => encode(sha256(message('blurit/5/text', salt, re, text)));

function workPrefix(net, { key, at, digest }) {
  const bytes = new Uint8Array(40);
  bytes.set(sha256(message('blurit/5/work', net, key, at, digest)));
  return bytes;
}

function zeroBits(hash) {
  let bits = 0;
  for (const byte of hash) {
    if (byte) return bits + Math.clz32(byte) - 24;
    bits += 8;
  }
  return bits;
}

// Each attempt fills 8 MiB of memory, which graphics cards are poor at. Node has
// a fast built-in version. Browsers run the same function in JavaScript.
const MEMORY = 8192;
export function puzzle(bytes, argon2 = builtin?.argon2Sync) {
  const salt = bytes.subarray(0, 16);
  return argon2
    ? argon2('argon2id', { message: bytes, nonce: salt, parallelism: 1, tagLength: 32, memory: MEMORY, passes: 1 })
    : argon2id(bytes, salt, { t: 1, m: MEMORY, p: 1, dkLen: 32 });
}

function workOf(bytes, pow) {
  new DataView(bytes.buffer).setBigUint64(32, BigInt(pow));
  return zeroBits(puzzle(bytes));
}

// Returns the public record and the private receipt that can withdraw it.
export async function createPost({ net, text, re = '', now = Date.now(), bits = WORK, stopped = () => false }) {
  networkName(net);
  text = clean(text);
  const secret = randomBytes(32);
  const key = publicKey(secret);
  const salt = encode(randomBytes(16));
  const core = { key, at: Math.floor(now / BUCKET) * BUCKET, digest: digestOf({ salt, re, text }) };
  const prefix = workPrefix(net, core);
  let pow = 0;
  while (workOf(prefix, pow) < bits) {
    pow++;
    await pause();   // keeps the page responsive
    check(!stopped(), 'Cancelled');
  }
  const sig = sign(secret, 'blurit/5/post', net, core.at, core.digest, pow);
  return {
    record: { v: 5, key, at: core.at, re, salt, text, pow, sig },
    receipt: { v: 5, net, at: core.at, digest: core.digest, pow, secret: encode(secret) }
  };
}

export function parseReceipt(value, net) {
  if (typeof value === 'string') {
    check(value.length <= 1024, 'Invalid receipt');
    try { value = JSON.parse(value); } catch { throw new Error('Invalid receipt'); }
  }
  exact(value, ['v', 'net', 'at', 'digest', 'pow', 'secret']);
  check(value.v === 5 && value.net === net, 'This receipt belongs to another network');
  const key = publicKey(decode(value.secret, 32));
  return { ...value, key };
}

// A withdrawal proves the original work again, so it is no cheaper to flood.
// It carries a salted digest, which says nothing about the removed text.
export function createRemoval(receipt, net) {
  const { key, at, digest, pow, secret } = parseReceipt(receipt, net);
  return { v: 5, key, at, digest, pow, gone: sign(decode(secret, 32), 'blurit/5/gone', net, at, digest) };
}

// With bits: 0 the work is not checked. Pages do that, because nodes have already
// refused cheap posts and the check is slow in a browser.
export function verifyRecord(record, { net, now, bits = WORK }) {
  const gone = record !== null && typeof record === 'object' && Object.hasOwn(record, 'gone');
  exact(record, gone
    ? ['v', 'key', 'at', 'digest', 'pow', 'gone']
    : ['v', 'key', 'at', 're', 'salt', 'text', 'pow', 'sig']);
  const { v, key, at, pow } = record;
  check(v === 5, 'Unsupported version');
  decode(key, 32);
  check(Number.isSafeInteger(at) && at >= 0 && at % BUCKET === 0, 'Invalid time');
  check(at <= now + BUCKET && now - at < TTL, 'Outside its lifetime');
  check(Number.isSafeInteger(pow) && pow >= 0, 'Invalid work');
  let digest;
  if (gone) {
    digest = record.digest;
    decode(digest, 32);
  } else {
    decode(record.salt, 16);
    check(clean(record.text) === record.text, 'Text is not in its clean form');
    // A reply names the post it answers by that post's one-time key.
    if (record.re !== '') decode(record.re, 32);
    check(record.re !== key, 'Invalid reply');
    digest = digestOf(record);
  }
  check(gone
    ? verified(key, record.gone, 'blurit/5/gone', net, at, digest)
    : verified(key, record.sig, 'blurit/5/post', net, at, digest, pow), 'Invalid signature');
  const work = bits ? workOf(workPrefix(net, { key, at, digest }), pow) : 0;
  check(work >= bits, 'Not enough work');
  return { record, key, at, digest, work, gone };
}
