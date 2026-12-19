import {verifyOpenDirectory,openPayload} from './open-network.js';
const DAY = 86_400_000;
const LIMIT = 65_536;
const encoder = new TextEncoder();

function check(ok, message = "Invalid directory") {
  if (!ok) throw new Error(message);
}

function shape(value, fields) {
  check(value !== null && typeof value === "object");
  const proto = Object.getPrototypeOf(value);
  check(proto === Object.prototype || proto === null);
  check(Reflect.ownKeys(value).length === fields.length);
  for (const field of fields) {
    const d = Object.getOwnPropertyDescriptor(value, field);
    check(d?.enumerable && Object.hasOwn(d, "value"));
  }
}

function list(value, min, max) {
  check(Array.isArray(value) && value.length >= min && value.length <= max);
  check(Reflect.ownKeys(value).length === value.length + 1);
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, i);
    check(d?.enumerable && Object.hasOwn(d, "value"));
  }
}

function decode(value, size, url = true) {
  check(typeof value === "string");
  check(value.length === (url ? Math.ceil(size * 4 / 3) : Math.ceil(size / 3) * 4));
  const raw = atob(url ? value.replaceAll("-", "+").replaceAll("_", "/") : value);
  const canonical = btoa(raw);
  check(raw.length === size && value === (url
    ? canonical.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
    : canonical));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

function base(value) {
  check(typeof value === "string");
  const u = new URL(value);
  const local = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value);
  check(u.origin === value && (local || (u.protocol === "https:" && !/\.onion\.?$/.test(u.hostname))));
  return local;
}

function positive(n) {
  return Number.isSafeInteger(n) && n > 0;
}

function pins(trust) {
  shape(trust, ["network", "keys", "minimum"]);
  const { network, keys, minimum } = trust;
  check(typeof network === "string" && network.length<=64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(network));
  check(positive(minimum));
  list(keys, 3, 9);
  const pinned = new Set();
  for (const key of keys) {
    decode(key, 32);
    check(!pinned.has(key));
    pinned.add(key);
  }
  return { network, minimum, pinned };
}

export function directoryPayload(doc) {
  if(doc.v===3) return openPayload(doc);
  const { network, version, issued, expires, nodes } = doc;
  return encoder.encode(JSON.stringify(["reblurit/directory/2", network, version,
    issued, expires, nodes.map(n => [n.origin, n.url, n.entry, n.config])]));
}

function validate(doc, trust, now, allowExpired = false) {
  shape(doc, ["v", "network", "version", "issued", "expires", "nodes", "signatures"]);
  const { v, network, version, issued, expires, nodes, signatures } = doc;
  check(v === 2 && network === trust.network && positive(version));
  check(version >= trust.minimum && Number.isSafeInteger(now) && now >= 0);
  check(Number.isSafeInteger(issued) && issued >= 0 && issued <= now);
  check(Number.isSafeInteger(expires) && expires > issued && expires - issued <= 7 * DAY);
  check(allowExpired || now < expires, "Expired directory");
  list(nodes, 2, 16);
  list(signatures, 0, trust.pinned.size);
  const origins = new Set(), urls = new Set(), signers = new Set(), configs = new Set();
  let local;
  const records = Array.from(nodes, node => {
    shape(node, ["origin", "url", "entry", "config"]);
    const { origin, url, entry, config } = node;
    decode(origin, 32);
    decode(config, 76, false);
    check(!origins.has(origin) && !configs.has(config) && !trust.pinned.has(origin));
    configs.add(config);
    origins.add(origin);
    for (const address of [url, entry]) {
      const test = base(address);
      local ??= test;
      check(test === local && !urls.has(address));
      urls.add(address);
    }
    return Object.freeze({ origin, url, entry, config });
  });
  const proofs = Array.from(signatures, proof => {
    shape(proof, ["key", "sig"]);
    const { key, sig } = proof;
    check(trust.pinned.has(key) && !signers.has(key));
    decode(sig, 64);
    signers.add(key);
    return Object.freeze({ key, sig });
  });
  return Object.freeze({ v, network, version, issued, expires,
    nodes: Object.freeze(records), signatures: Object.freeze(proofs) });
}

export function validateDraft(doc, trust, now = Date.now()) {
  return validate(doc, pins(trust), now);
}

async function verify(doc, trust, now, allowExpired = false) {
  const copy = validate(doc, trust, now, allowExpired);
  check(copy.signatures.length * 2 > trust.pinned.size, "Insufficient signatures");
  const payload = directoryPayload(copy);
  await Promise.all(copy.signatures.map(async ({ key, sig }) => {
    const publicKey = await crypto.subtle.importKey(
      "raw", decode(key, 32), "Ed25519", false, ["verify"]);
    check(await crypto.subtle.verify("Ed25519", publicKey, decode(sig, 64), payload),
      "Invalid signature");
  }));
  return copy;
}

export async function verifyDirectory(doc, trust, now = Date.now()) {
  if(trust?.mode==='open') return verifyOpenDirectory(doc, trust, now);
  return verify(doc, pins(trust), now);
}

async function download(seed, fetcher, signal) {
  const response = await fetcher(`${seed}/relay/v2/directory`, {
    method: "GET", redirect: "error", credentials: "omit", referrer: "",
    referrerPolicy: "no-referrer", cache: "no-store", signal
  });
  check(response.ok && !response.redirected && response.body);
  const reader = response.body.getReader();
  const bytes = new Uint8Array(LIMIT);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      check(value instanceof Uint8Array && value.length <= LIMIT - length);
      bytes.set(value, length);
      length += value.length;
    }
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
}

async function request(seed, fetcher, trust, now) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  const { signal } = controller;
  try {
    return await Promise.race([
      new Promise((_, reject) => signal.addEventListener("abort",
        () => reject(new Error("Directory timeout")), { once: true })),
      download(seed, fetcher, signal).then(doc => verify(doc, trust, now()))
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function discover({ trust, current, seeds, now = Date.now, fetcher = fetch }) {
  const trusted = pins(trust);
  list(seeds, 0, 16);
  const publishers = Array.from(seeds);
  check(new Set(publishers).size === publishers.length);
  let local;
  for (const seed of publishers) {
    const test = base(seed);
    local ??= test;
    check(test === local);
  }
  const prior = current === null ? null : await verify(current,
    { ...trusted, minimum: 1 }, now(), true);
  const results = await Promise.allSettled(publishers.map(s => request(s, fetcher, trusted, now)));
  const versions = new Map();
  const time = now();
  check(Number.isSafeInteger(time) && time >= 0);
  let best = null;
  for (const doc of [prior, ...results.filter(r => r.status === "fulfilled").map(r => r.value)]) {
    if (!doc) continue;
    const payload = new TextDecoder().decode(directoryPayload(doc));
    check(!versions.has(doc.version) || versions.get(doc.version) === payload,
      "Conflicting signed directory payloads");
    versions.set(doc.version, payload);
    if (doc.version >= Math.max(trusted.minimum, prior?.version ?? 1) &&
        doc.issued <= time && time < doc.expires && doc.version > (best?.version ?? 0)) best = doc;
  }
  check(best, "No valid directory available");
  return best;
}
