const EXPIRES = 8_640_000_000_000_000;
const encoder = new TextEncoder();
const NODE_FIELDS = ["origin", "url", "entry", "config"];
const CARD_FIELDS = ["v", "network", ...NODE_FIELDS, "sig"];

function check(ok, message = "Invalid open directory") {
  if (!ok) throw new Error(message);
}

function shape(value, fields) {
  check(value !== null && typeof value === "object" && !Array.isArray(value));
  const proto = Object.getPrototypeOf(value);
  check(proto === Object.prototype || proto === null);
  check(Reflect.ownKeys(value).length === fields.length);
  for (const field of fields) {
    const d = Object.getOwnPropertyDescriptor(value, field);
    check(d?.enumerable && Object.hasOwn(d, "value"));
  }
}

function list(value) {
  check(Array.isArray(value) && value.length >= 1 && value.length <= 16);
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
  check(u.origin === value && (local ||
    (u.protocol === "https:" && !/\.onion\.?$/.test(u.hostname))),
    "Invalid open peer URL");
  return local;
}

function networkName(value) {
  check(typeof value === "string" && value.length <= 64 &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value), "Invalid network name");
}

function nodeTuple({ origin, url, entry, config }) {
  return [origin, url, entry, config];
}

export function openCardPayload(card) {
  return encoder.encode(JSON.stringify([
    "blurit/open-card/3", card.network, ...nodeTuple(card)
  ]));
}

export function openPayload(doc) {
  const { network, version, issued, expires, nodes } = doc;
  return encoder.encode(JSON.stringify([
    "blurit/directory/3", network, version, issued, expires, nodes.map(nodeTuple)
  ]));
}

function pins(trust) {
  shape(trust, ["mode", "network", "origins"]);
  check(trust.mode === "open", "Open mode requires explicit opt-in");
  networkName(trust.network);
  list(trust.origins);
  const pinned = new Set();
  for (let i = 0; i < trust.origins.length; i++) {
    const origin = trust.origins[i];
    decode(origin, 32);
    check(!pinned.has(origin), "Duplicate pinned origin");
    pinned.add(origin);
  }
  return pinned;
}

export async function verifyOpenDirectory(doc, trust, now = Date.now()) {
  const pinned = pins(trust);
  shape(doc, ["v", "network", "version", "issued", "expires", "nodes", "cards"]);
  const { v, network, version, issued, expires, nodes, cards } = doc;
  check(v === 3 && network === trust.network && version === 1);
  check(Object.is(issued, 0) && expires === EXPIRES);
  check(Number.isSafeInteger(now) && now >= 0 && now < expires);
  list(nodes);
  list(cards);
  check(nodes.length === pinned.size && cards.length === nodes.length,
    "Open directory must match the complete follow list");

  const urls = new Set(), configs = new Set();
  const records = [], proofs = [];
  let local;

  // Snapshot every field before the first asynchronous operation.
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i], card = cards[i];
    shape(node, NODE_FIELDS);
    shape(card, CARD_FIELDS);
    const { origin, url, entry, config } = node;
    check(pinned.delete(origin), "Unpinned or duplicate origin");
    decode(config, 76, false);
    check(!configs.has(config), "Duplicate gateway configuration");
    configs.add(config);
    for (const address of [url, entry]) {
      const test = base(address);
      local ??= test;
      check(test === local && !urls.has(address),
        "Mixed transports or duplicate peer URL");
      urls.add(address);
    }
    check(card.v === 3 && card.network === network &&
      card.origin === origin && card.url === url &&
      card.entry === entry && card.config === config,
      "Card does not match its directory node");
    const { sig } = card;
    decode(sig, 64);
    const record = Object.freeze({ origin, url, entry, config });
    records.push(record);
    proofs.push(Object.freeze({ v: 3, network, ...record, sig }));
  }

  await Promise.all(proofs.map(async card => {
    const key = await crypto.subtle.importKey(
      "raw", decode(card.origin, 32), "Ed25519", false, ["verify"]);
    check(await crypto.subtle.verify(
      "Ed25519", key, decode(card.sig, 64), openCardPayload(card)),
      "Invalid open card signature");
  }));

  return Object.freeze({
    v, network, version, issued, expires,
    nodes: Object.freeze(records),
    cards: Object.freeze(proofs)
  });
}

export async function openFromCards(cards, now = Date.now()) {
  list(cards);
  for (let i = 0; i < cards.length; i++) shape(cards[i], CARD_FIELDS);
  const network = cards[0].network;
  const origins = [], nodes = [];
  for (let i = 0; i < cards.length; i++) {
    const { origin, url, entry, config } = cards[i];
    origins.push(origin);
    nodes.push({ origin, url, entry, config });
  }
  const trust = Object.freeze({
    mode: "open", network, origins: Object.freeze(origins)
  });
  const directory = await verifyOpenDirectory({
    v: 3, network, version: 1, issued: 0, expires: EXPIRES, nodes, cards
  }, trust, now);
  return Object.freeze({ trust, directory });
}
