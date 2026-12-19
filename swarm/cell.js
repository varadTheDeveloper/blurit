// Fixed-size layered packets ("cells"). Runs unchanged in Node and in browsers.
//
// Every cell on the wire has the same length, whether it carries a post, a
// withdrawal, a report or nothing. Each hop removes one layer and learns only
// the next hop and how long to wait. Layers use the X-Wing construction
// (X25519 and ML-KEM-768 together) so that traffic recorded today stays sealed
// unless both are broken.
//
// Known limit: the clear first byte tells a hop how many layers remain, so the
// first hop knows it is first. Loopix and Outfox accept the same property.
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { ml_kem768_x25519 as kem } from '@noble/post-quantum/hybrid.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import { builtin, randomBytes, sha256, message, check, encode, decode } from './core.js';

export const MAX_HOPS = 4;
export const MAX_DELAY = 5 * 60_000;
export const PAYLOAD = 2048;

const CT = 1120;
const SEAL = CT + 16;
const HEAD = 5;                      // type and delay
const NEXT = 32;                     // identity of the next hop
const DROP = 0, FORWARD = 1, DELIVER = 2;
const SIZES = [0, SEAL + HEAD + 2 + PAYLOAD];
for (let n = 2; n <= MAX_HOPS; n++) SIZES[n] = SEAL + HEAD + NEXT + SIZES[n - 1];
export const CELL = SIZES[MAX_HOPS] + 1;

// X-Wing from Node's built-in parts. It gives the same results as the library
// version, many times faster on a small server.
const DER = Object.fromEntries(Object.entries({
  mlPrivate: '3054020100300b060960864801650304040204428040', mlPublic: '308204b2300b0609608648016503040402038204a100',
  xPrivate: '302e020100300506032b656e04220420', xPublic: '302a300506032b656e032100', label: '5c2e2f2f5e5c'
}).map(([name, hex]) => [name, hexToBytes(hex)]));
const secretOf = (prefix, raw) => builtin.createPrivateKey({ key: concatBytes(prefix, raw), format: 'der', type: 'pkcs8' });
const publicOf = (prefix, raw) => builtin.createPublicKey({ key: concatBytes(prefix, raw), format: 'der', type: 'spki' });
const combine = (ml, x, ctX, pkX) => new Uint8Array(builtin.createHash('sha3-256')
  .update(ml).update(x).update(ctX).update(pkX).update(DER.label).digest());

export const fast = builtin && {
  prepare(seed) {
    const wide = builtin.createHash('shake256', { outputLength: 96 }).update(seed).digest();
    return { ml: secretOf(DER.mlPrivate, wide.subarray(0, 64)), x: secretOf(DER.xPrivate, wide.subarray(64)) };
  },
  encapsulate(pub) {
    const pkX = pub.subarray(1184);
    const own = builtin.generateKeyPairSync('x25519');
    const ctX = new Uint8Array(own.publicKey.export({ format: 'der', type: 'spki' }).subarray(12));
    const { sharedKey, ciphertext } = builtin.encapsulate(publicOf(DER.mlPublic, pub.subarray(0, 1184)));
    const x = builtin.diffieHellman({ privateKey: own.privateKey, publicKey: publicOf(DER.xPublic, pkX) });
    return { cipherText: concatBytes(new Uint8Array(ciphertext), ctX), sharedSecret: combine(sharedKey, x, ctX, pkX) };
  },
  decapsulate(ct, { ml, x }, pub) {
    const ctX = ct.subarray(1088);
    return combine(builtin.decapsulate(ml, ct.subarray(0, 1088)),
      builtin.diffieHellman({ privateKey: x, publicKey: publicOf(DER.xPublic, ctX) }), ctX, pub.subarray(1184));
  }
};
// Use the fast version only where it exists and proves that it agrees.
const agrees = (() => {
  try {
    const { publicKey, secretKey } = kem.keygen(new Uint8Array(32).fill(7));
    const { cipherText, sharedSecret } = fast.encapsulate(publicKey);
    return encode(kem.decapsulate(cipherText, secretKey)) === encode(sharedSecret) &&
      encode(fast.decapsulate(cipherText, fast.prepare(secretKey), publicKey)) === encode(sharedSecret);
  } catch { return false; }
})();

export function mixKeys(seed = randomBytes(32)) {
  const { publicKey, secretKey } = kem.keygen(seed);
  return { pub: encode(publicKey), publicKey, secretKey, ready: agrees ? fast.prepare(secretKey) : null };
}
export const mixKey = value => decode(value, 1216);

function cipher(shared, ct, publicKey, depth) {
  // The whole transcript goes into the key, so a swapped ciphertext fails.
  const okm = hkdf(sha256, shared, undefined,
    message('blurit/5/cell', depth, encode(sha256(ct)), encode(sha256(publicKey))), 44);
  return chacha20poly1305(okm.subarray(0, 32), okm.subarray(32), Uint8Array.of(depth));
}

function wrap(publicKey, depth, plain) {
  const { cipherText, sharedSecret } = (agrees ? fast : kem).encapsulate(publicKey);
  const out = new Uint8Array(CT + plain.length + 16);
  out.set(cipherText);
  out.set(cipher(sharedSecret, cipherText, publicKey, depth).encrypt(plain), CT);
  return out;
}

function pad(depth, blob) {
  const cell = randomBytes(CELL);
  cell[0] = depth;
  cell.set(blob, 1);
  return cell;
}

// hops: [{ id, pub, delay }], first to last. A null payload makes cover traffic.
export function seal(hops, payload) {
  check(hops.length >= 1 && hops.length <= MAX_HOPS, 'Invalid route');
  let blob;
  for (let i = hops.length - 1; i >= 0; i--) {
    const depth = hops.length - i;
    const last = depth === 1;
    const plain = new Uint8Array(SIZES[depth] - SEAL);
    const view = new DataView(plain.buffer);
    plain[0] = last ? (payload === null ? DROP : DELIVER) : FORWARD;
    check(hops[i].delay >= 0 && hops[i].delay <= MAX_DELAY, 'Invalid delay');
    view.setUint32(1, Math.floor(hops[i].delay));
    if (!last) {
      plain.set(decode(hops[i + 1].id, 32), HEAD);
      plain.set(blob, HEAD + NEXT);
    } else if (payload !== null) {
      const body = new TextEncoder().encode(JSON.stringify(payload));
      check(body.length <= PAYLOAD, 'Payload too large');
      view.setUint16(HEAD, body.length);
      plain.set(body, HEAD + 2);
    }
    blob = wrap(mixKey(hops[i].pub), depth, plain);
  }
  return pad(hops.length, blob);
}

// Identifies a cell without its malleable padding, for replay detection.
export function cellTag(cell) {
  check(cell.length === CELL && cell[0] >= 1 && cell[0] <= MAX_HOPS, 'Invalid cell');
  return encode(sha256(cell.subarray(0, 1 + SIZES[cell[0]])));
}

export function open(cell, keys) {
  check(cell.length === CELL && cell[0] >= 1 && cell[0] <= MAX_HOPS, 'Invalid cell');
  const depth = cell[0];
  const ct = cell.subarray(1, 1 + CT);
  const body = cell.subarray(1 + CT, 1 + SIZES[depth]);
  let plain;
  for (const { secretKey, publicKey, ready } of keys) {
    try {
      plain = cipher(ready ? fast.decapsulate(ct, ready, publicKey) : kem.decapsulate(ct, secretKey), ct, publicKey, depth).decrypt(body);
      break;
    } catch { /* try the previous key */ }
  }
  check(plain, 'Cannot open cell');
  const view = new DataView(plain.buffer, plain.byteOffset, plain.length);
  const type = plain[0];
  const delay = view.getUint32(1);
  check(delay <= MAX_DELAY, 'Invalid delay');
  if (depth > 1) {
    check(type === FORWARD, 'Invalid layer');
    return {
      type: 'forward', delay, next: encode(plain.subarray(HEAD, HEAD + NEXT)),
      cell: pad(depth - 1, plain.subarray(HEAD + NEXT))
    };
  }
  if (type === DROP) return { type: 'drop', delay };
  check(type === DELIVER, 'Invalid layer');
  const length = view.getUint16(HEAD);
  check(length <= PAYLOAD, 'Invalid length');
  const text = new TextDecoder('utf-8', { fatal: true })
    .decode(plain.subarray(HEAD + 2, HEAD + 2 + length));
  return { type: 'deliver', delay, payload: JSON.parse(text) };
}
