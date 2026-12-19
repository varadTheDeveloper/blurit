import { createPrivateKey, createPublicKey, ECDH, sign, verify } from "node:crypto";
import { isIP } from "node:net";
import { types } from "node:util";
import { openCardPayload, openFromCards } from "./open-network.js";

const DAY = 86_400_000;
const MAX_TIME = 8_640_000_000_000_000;
const CARD_FIELDS = ["v", "network", "origin", "url", "entry", "config", "sig"];
const INVITE_FIELDS = [
  "v", "card", "revision", "issued", "expires", "share",
  "status", "previous", "sig", "rotation"
];
const PREFIX = Buffer.from("004a010010", "hex");
const SUITE = Buffer.from("000400010001", "hex");

function check(ok, message = "Invalid invitation") {
  if (!ok) throw new Error(message);
}

function snapshot(value, fields) {
  check(value !== null && typeof value === "object" &&
    !Array.isArray(value) && !types.isProxy(value));
  const proto = Object.getPrototypeOf(value);
  check(proto === Object.prototype || proto === null);
  check(Reflect.ownKeys(value).length === fields.length);
  const copy = {};
  for (const field of fields) {
    const d = Object.getOwnPropertyDescriptor(value, field);
    check(d?.enumerable && Object.hasOwn(d, "value"));
    copy[field] = d.value;
  }
  return copy;
}

function decode(value, size, encoding = "base64url") {
  const length = encoding === "base64url"
    ? Math.ceil(size * 4 / 3)
    : Math.ceil(size / 3) * 4;
  check(typeof value === "string" && value.length === length,
    "Invalid encoding");
  const bytes = Buffer.from(value, encoding);
  check(bytes.length === size && bytes.toString(encoding) === value,
    "Noncanonical encoding");
  return bytes;
}

function publicKey(origin) {
  const bytes = decode(origin, 32);
  const y = Buffer.from(bytes);
  y[31] &= 0x7f;
  const coordinate = BigInt(`0x${y.reverse().toString("hex")}`);
  const p = (1n << 255n) - 19n;
  const torsion = BigInt("0x05fc536d880238b13933c6d305acdfd5f098eff289f4c345b027b2c28f95e826");
  check(coordinate > 1n && coordinate < p - 1n &&
    coordinate !== torsion && coordinate !== p - torsion,
    "Invalid Ed25519 origin");
  return createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: origin },
    format: "jwk"
  });
}

function signer(pem) {
  check(typeof pem === "string" || Buffer.isBuffer(pem),
    "Expected an Ed25519 private key");
  const key = createPrivateKey(pem);
  check(key.asymmetricKeyType === "ed25519",
    "Expected an Ed25519 private key");
  const origin = createPublicKey(key).export({ format: "jwk" }).x;
  return { key, origin };
}

function validateConfig(config) {
  const bytes = decode(config, 76, "base64");
  check(bytes.subarray(0, 5).equals(PREFIX) &&
    bytes.subarray(70).equals(SUITE) && bytes[5] === 4,
    "Invalid OHTTP configuration");
  const point = bytes.subarray(5, 70);
  check(ECDH.convertKey(point, "prime256v1", undefined, undefined, "uncompressed")
    .equals(point), "Invalid P-256 public key");
}

function validateAddress(value, local) {
  check(typeof value === "string" && value.length <= 300,
    "Invalid peer URL");
  const u = new URL(value);
  check(u.origin === value && !u.username && !u.password &&
    u.pathname === "/" && !u.search && !u.hash, "Invalid peer URL");

  if (local) {
    check(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value) &&
      u.port !== "", "Expected an explicit loopback HTTP port");
    return;
  }

  const host = u.hostname;
  check(u.protocol === "https:" && host.length <= 253 &&
    host.includes(".") && !isIP(host) &&
    !/(?:^|\.)(?:onion|localhost|local|internal|home\.arpa)$/.test(host) &&
    host.split(".").every(label =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)),
    "Expected a canonical public HTTPS hostname");
}

function validateCard(card, local) {
  check(card.v === 3 && typeof card.network === "string" &&
    card.network.length <= 64 &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(card.network),
    "Invalid open card");
  publicKey(card.origin);
  validateAddress(card.url, local);
  validateAddress(card.entry, local);
  check(card.url !== card.entry, "Duplicate peer URL");
  validateConfig(card.config);
}

function localCard(card) {
  return typeof card.url === "string" && card.url.startsWith("http://");
}

function timestamp(value) {
  return Number.isSafeInteger(value) && value >= 0 &&
    !Object.is(value, -0) && value < MAX_TIME;
}

function validateFields(invite, now, allowExpired) {
  const { v, revision, issued, expires, share, status, previous, card } = invite;
  check(v === 4, "Invalid invitation version");
  check(Number.isSafeInteger(revision) && revision > 0,
    "Invalid invitation revision");
  check(timestamp(now) && timestamp(issued) && timestamp(expires) &&
    issued <= now && expires > issued && expires - issued <= 90 * DAY,
    "Invalid invitation lifetime");
  check(allowExpired || now < expires, "Expired invitation");
  check(typeof share === "boolean", "Invalid sharing preference");
  check(status === "active" || status === "revoked",
    "Invalid invitation status");
  if (previous !== null) {
    check(previous !== card.origin, "Rotation requires a different origin");
    publicKey(previous);
  }
}

function payload(invite, rotation = false) {
  const { card, revision, issued, expires, share, status, previous } = invite;
  const fields = [
    rotation ? "blurit/invitation-rotation/4" : "blurit/invitation/4",
    invite.v,
    [card.v, card.network, card.origin, card.url, card.entry, card.config, card.sig],
    revision, issued, expires, share, status, previous
  ];
  if (rotation) fields.push(invite.sig);
  return Buffer.from(JSON.stringify(fields));
}

export async function makeCard({ network, url, entry, pem, config }) {
  const { key, origin } = signer(pem);
  const card = { v: 3, network, origin, url, entry, config };
  validateCard(card, localCard(card));
  card.sig = sign(null, openCardPayload(card), key).toString("base64url");
  const { directory } = await openFromCards([card]);
  return directory.cards[0];
}

export async function issueInvitation({
  card, pem, revision, share = false, status = "active",
  previousPem = null, now = Date.now(), lifetime = 30 * DAY
}) {
  const copy = snapshot(card, CARD_FIELDS);
  const current = signer(pem);
  check(current.origin === copy.origin, "Publisher key does not match card");
  const old = previousPem === null ? null : signer(previousPem);
  check(timestamp(now) && Number.isSafeInteger(lifetime) &&
    lifetime > 0 && lifetime <= 90 * DAY, "Invalid invitation lifetime");

  const invite = {
    v: 4, card: copy, revision, issued: now, expires: now + lifetime,
    share, status, previous: old?.origin ?? null, sig: null, rotation: null
  };
  validateFields(invite, now, false);
  validateCard(copy, localCard(copy));
  const { directory } = await openFromCards([copy], now);
  invite.card = directory.cards[0];
  invite.sig = sign(null, payload(invite), current.key).toString("base64url");
  if (old) {
    invite.rotation = sign(null, payload(invite, true), old.key)
      .toString("base64url");
  }
  return Object.freeze(invite);
}

export async function verifyInvitation(invite, {
  network, now = Date.now(), allowExpired = false, local = false
} = {}) {
  check(typeof local === "boolean" && typeof allowExpired === "boolean",
    "Invalid verification options");
  const copy = snapshot(invite, INVITE_FIELDS);
  copy.card = snapshot(copy.card, CARD_FIELDS);
  validateFields(copy, now, allowExpired);
  validateCard(copy.card, local);
  check(network === undefined || copy.card.network === network,
    "Invitation network mismatch");

  const signature = decode(copy.sig, 64);
  let rotation = null;
  if (copy.previous === null) {
    check(copy.rotation === null, "Unexpected rotation signature");
  } else {
    rotation = decode(copy.rotation, 64);
  }

  const { directory } = await openFromCards([copy.card], now);
  copy.card = directory.cards[0];
  check(verify(null, payload(copy), publicKey(copy.card.origin), signature),
    "Invalid invitation signature");
  if (rotation !== null) {
    check(verify(null, payload(copy, true), publicKey(copy.previous), rotation),
      "Invalid rotation signature");
  }

  // Authentication alone never adds a peer to the follow list.
  return Object.freeze(copy);
}
