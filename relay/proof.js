// proof.js
const encoder = new TextEncoder();
const encode = value => encoder.encode(JSON.stringify(value));
const digest = async value =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', encode(value)));

function check(condition) {
  if (!condition) throw new Error('Invalid proof');
}

function exact(obj, fields) {
  check(obj !== null && typeof obj === 'object' && !Array.isArray(obj));
  check(Reflect.ownKeys(obj).length === fields.length);
  for (const field of fields)
    check(Object.hasOwn(obj, field) && 'value' in Object.getOwnPropertyDescriptor(obj, field));
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(value, size) {
  check(typeof value === 'string' && value.length === Math.ceil(size * 4 / 3));
  check(/^[A-Za-z0-9_-]+$/.test(value));
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
  check(bytes.length === size && base64url(bytes) === value);
  return bytes;
}

const uint = n => Number.isSafeInteger(n) && n >= 0;
const hash = async value => base64url(await digest(value));

export async function verifyProof(item, network, approved, now) {
  exact(item, ['event', 'proof']);
  const { event, proof } = item;
  exact(event, ['v', 'origin', 'id', 'nonce', 'seq', 'kind', 'created', 'text', 'sig']);
  exact(proof, ['revision', 'issued', 'count', 'index', 'path', 'sig']);

  const { v, origin, id, nonce, seq, kind, created, text, sig } = event;
  const { revision, issued, count, index, path, sig: snapshotSig } = proof;

  check(typeof network === 'string' && approved instanceof Set);
  check(v === 1 && kind === 'post' && approved.has(origin));
  const publicKey = decode(origin, 32);
  const eventSignature = decode(sig, 64);
  const snapshotSignature = decode(snapshotSig, 64);

  check(typeof nonce === 'string' && /^[0-9a-f]{32}$/.test(nonce));
  check(typeof id === 'string' && /^[0-9a-f]{64}$/.test(id));
  check(uint(revision) && uint(seq) && seq > 0 && seq <= revision);
  check(uint(created) && uint(issued) && uint(now) && created <= issued && issued <= now);
  check(now - created < 172800000 && now - issued < 120000);
  check(uint(count) && count >= 1 && count <= 1000 && uint(index) && index < count);
  check(typeof text === 'string' && text.length >= 1 && text.length <= 500);
  check(text === text.trim() && !text.includes('\0') && text.isWellFormed());
  check(!/(https?:\/\/|www\.)\S+/i.test(text));

  check(Array.isArray(path) && path.length === Math.ceil(Math.log2(count)));
  const siblings = [];
  for (let i = 0; i < path.length; i++) {
    check(Object.hasOwn(path, i));
    const sibling = path[i];
    decode(sibling, 32);
    siblings.push(sibling);
  }

  const idBytes = await digest(['reblurit/id/1', origin, created, nonce]);
  check(id === Array.from(idBytes, b => b.toString(16).padStart(2, '0')).join(''));

  const key = await crypto.subtle.importKey('raw', publicKey, 'Ed25519', false, ['verify']);
  const verify = (signature, value) =>
    crypto.subtle.verify('Ed25519', key, signature, encode(value));

  check(await verify(eventSignature,
    ['reblurit/event/1', origin, id, nonce, seq, kind, created, text]));

  let root = await hash(['reblurit/leaf/2', sig]);
  let position = index, width = count;
  for (const sibling of siblings) {
    if (width % 2 && position === width - 1) check(sibling === root);
    const [left, right] = position % 2 ? [sibling, root] : [root, sibling];
    root = await hash(['reblurit/branch/2', left, right]);
    position = Math.floor(position / 2);
    width = Math.ceil(width / 2);
  }
  check(width === 1 && position === 0);

  check(await verify(snapshotSignature,
    ['reblurit/snapshot/2', network, origin, revision, issued, count, root]));

  return {
    id, text, created_at: new Date(created).toISOString(),
    validUntil: Math.min(issued + 120000, created + 172800000),
    origin, revision
  };
}
