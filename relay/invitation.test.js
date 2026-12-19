import test from "node:test";
import assert from "node:assert/strict";
import { createECDH, generateKeyPairSync, sign } from "node:crypto";
import { openCardPayload, openFromCards } from "./open-network.js";
import { issueInvitation, makeCard, verifyInvitation } from "./invitation.js";

const DAY = 86_400_000;
const now = 1_800_000_000_000;
const network = "blurit-test";

function privatePem(type = "ed25519") {
  return generateKeyPairSync(type).privateKey.export({
    type: "pkcs8", format: "pem"
  });
}

function gatewayConfig() {
  const ecdh = createECDH("prime256v1");
  return Buffer.concat([
    Buffer.from("004a010010", "hex"),
    ecdh.generateKeys(),
    Buffer.from("000400010001", "hex")
  ]).toString("base64");
}

const pem = privatePem();
const previousPem = privatePem();
const options = {
  network, pem, config: gatewayConfig(),
  url: "https://publisher.example",
  entry: "https://entry.example"
};
const card = await makeCard(options);

function issue(overrides = {}) {
  return issueInvitation({ card, pem, revision: 1, now, ...overrides });
}

function checkInvite(invite, overrides = {}) {
  return verifyInvitation(invite, { network, now, ...overrides });
}

function change(value) {
  return (value[0] === "A" ? "B" : "A") + value.slice(1);
}

function resignCard(overrides) {
  const copy = { ...card, ...overrides };
  copy.sig = sign(null, openCardPayload(copy), pem).toString("base64url");
  return copy;
}

test("makeCard produces a compatible immutable signed v3 card", async () => {
  const { directory } = await openFromCards([card], now);
  assert.deepEqual(directory.cards[0], card);
  assert.equal(card.v, 3);
  assert.equal(card.origin.length, 43);
  assert.equal(card.sig.length, 86);
  assert.ok(Object.isFrozen(card));
  assert.deepEqual(await makeCard(options), card);
});

test("default invitation is private, active and valid for 30 days", async () => {
  const invite = await issue();
  const verified = await checkInvite(JSON.parse(JSON.stringify(invite)));
  assert.deepEqual(verified, invite);
  assert.equal(verified.v, 4);
  assert.equal(verified.revision, 1);
  assert.equal(verified.issued, now);
  assert.equal(verified.expires, now + 30 * DAY);
  assert.equal(verified.share, false);
  assert.equal(verified.status, "active");
  assert.equal(verified.previous, null);
  assert.equal(verified.rotation, null);
  assert.equal(verified.sig.length, 86);
  assert.ok(Object.isFrozen(invite));
  assert.ok(Object.isFrozen(verified));
  assert.ok(Object.isFrozen(verified.card));
  assert.notEqual(verified, invite);
  assert.notEqual(verified.card, invite.card);
  assert.equal(Object.hasOwn(verified, "trust"), false);
  assert.deepEqual(await verifyInvitation(invite, { now }), invite);
  await assert.rejects(checkInvite(invite, { network: "other" }));
});

test("revocations and explicit sharing are authenticated", async () => {
  const invite = await issue({ revision: 9, share: true, status: "revoked" });
  assert.deepEqual(await checkInvite(invite), invite);
  for (const override of [
    { v: 3 }, { revision: 10 }, { issued: now - 1 },
    { expires: invite.expires + 1 }, { share: false },
    { status: "active" }, { sig: change(invite.sig) }
  ]) {
    await assert.rejects(checkInvite({ ...invite, ...override }));
  }
});

test("publisher must sign both the card and invitation", async () => {
  await assert.rejects(issue({ pem: previousPem }));
  await assert.rejects(issue({ card: { ...card, sig: change(card.sig) } }));
  await assert.rejects(makeCard({ ...options, pem: privatePem("ed448") }));
  const invite = await issue();
  const replacement = await makeCard({ ...options, entry: "https://other.example" });
  const other = await makeCard({ ...options, pem: previousPem });
  for (const alternative of [
    replacement, other, { ...card, sig: change(card.sig) },
    { ...card, origin: other.origin }, { ...card, network: "other" }
  ]) {
    await assert.rejects(checkInvite({ ...invite, card: alternative }));
  }
});

test("rotation binds the old origin to the entire new invitation", async () => {
  const oldCard = await makeCard({ ...options, pem: previousPem });
  const invite = await issue({ previousPem, revision: 2 });
  assert.equal(invite.previous, oldCard.origin);
  assert.equal(invite.rotation.length, 86);
  assert.deepEqual(await checkInvite(invite), invite);
  await assert.rejects(issue({ previousPem: pem }));
  const next = await issue({ previousPem, revision: 3 });
  const shared = await issue({ previousPem, revision: 2, share: true });
  const unrelated = await makeCard({ ...options, pem: privatePem() });
  for (const override of [
    { previous: null }, { previous: card.origin },
    { previous: unrelated.origin }, { rotation: null },
    { rotation: invite.sig }, { rotation: change(invite.rotation) },
    { rotation: next.rotation }, { rotation: shared.rotation },
    { previous: null, rotation: null }
  ]) {
    await assert.rejects(checkInvite({ ...invite, ...override }));
  }
  await assert.rejects(checkInvite({ ...await issue(), rotation: invite.rotation }));
});

test("revision, status, sharing and time bounds are strict", async () => {
  for (const revision of [0, -1, 1.5, NaN, Infinity, "1", 2 ** 53, null]) {
    await assert.rejects(issue({ revision }));
  }
  for (const share of [0, 1, "true", null, {}]) {
    await assert.rejects(issue({ share }));
  }
  for (const status of ["", "ACTIVE", "expired", null, false]) {
    await assert.rejects(issue({ status }));
  }
  for (const lifetime of [0, -1, 0.5, NaN, Infinity, "100", 90 * DAY + 1]) {
    await assert.rejects(issue({ lifetime }));
  }
  for (const time of [-0, -1, 0.5, NaN, Infinity, "1", 2 ** 53]) {
    await assert.rejects(issue({ now: time }));
  }
  const invite = await issue({ revision: Number.MAX_SAFE_INTEGER, lifetime: 90 * DAY });
  assert.deepEqual(await checkInvite(invite, { now: invite.expires - 1 }), invite);
  await assert.rejects(checkInvite(invite, { now: invite.expires }));
  await assert.rejects(checkInvite(invite, { now: now - 1, allowExpired: true }));
  await assert.rejects(checkInvite(invite, { now: NaN }));
  await assert.rejects(checkInvite(invite, { allowExpired: 1 }));
  await assert.rejects(checkInvite(invite, { local: "false" }));
});

test("expired revision reconstruction still requires every proof", async () => {
  const invite = await issue({
    lifetime: 1, previousPem, revision: 8, status: "revoked"
  });
  const expired = { now: now + 10, allowExpired: true };
  await assert.rejects(checkInvite(invite, { now: now + 10 }));
  assert.deepEqual(await checkInvite(invite, expired), invite);
  for (const override of [
    { revision: 9 }, { sig: change(invite.sig) },
    { rotation: change(invite.rotation) },
    { card: { ...card, sig: change(card.sig) } },
    { expires: now }, { expires: now + 91 * DAY }
  ]) {
    await assert.rejects(checkInvite({ ...invite, ...override }, expired));
  }
  await assert.rejects(checkInvite(invite, { ...expired, network: "other" }));
});

test("only explicit local mode accepts loopback HTTP peers", async () => {
  const local = await makeCard({
    ...options, url: "http://127.0.0.1:8080", entry: "http://127.0.0.1:8081"
  });
  const invite = await issue({ card: local });
  await assert.rejects(checkInvite(invite));
  assert.deepEqual(await checkInvite(invite, { local: true }), invite);
  await assert.rejects(checkInvite(await issue(), { local: true }));
  for (const url of [
    "http://127.0.0.1", "http://127.0.0.1:80", "http://127.0.0.1:0",
    "http://127.0.0.1:08081", "http://127.0.0.1:65536",
    "http://localhost:8080", "http://127.0.0.2:8080",
    "http://[::1]:8080", "http://127.0.0.1:8080/",
    "http://127.0.0.1:8080#x", options.url
  ]) {
    await assert.rejects(makeCard({ ...options, url, entry: local.entry }));
  }
});

test("rejects noncanonical, private and malformed public origins", async () => {
  for (const url of [
    "http://publisher.example", "https://publisher.example/",
    "https://publisher.example/path", "https://publisher.example?",
    "https://publisher.example#fragment", "https://user@publisher.example",
    "https://user:pass@publisher.example", "https://Publisher.example",
    "https://publisher.example:443", "https://publisher.example.",
    "https://publisher..example", "https://-publisher.example",
    "https://publisher-.example", "https://bad_name.example",
    "https://localhost", "https://peer.localhost", "https://peer.local",
    "https://peer.onion", "https://127.0.0.1", "https://192.168.1.1",
    "https://[::1]", "https://single", "https://é.example",
    `https://${"a".repeat(64)}.example`, options.entry
  ]) {
    await assert.rejects(makeCard({ ...options, url }));
    await assert.rejects(issue({ card: resignCard({ url }) }));
  }
  await assert.rejects(makeCard({ ...options, entry: "https://entry.example/a" }));
  await assert.rejects(makeCard({ ...options, network: "Bad Network" }));
  const custom = await makeCard({ ...options, url: "https://publisher.example:8443" });
  assert.deepEqual(await checkInvite(await issue({ card: custom })).then(i => i.card), custom);
});

test("OHTTP configuration requires the exact suite and a valid P-256 point", async () => {
  const raw = Buffer.from(card.config, "base64");
  const invalid = [
    card.config.slice(0, -2), card.config + "\n",
    raw.toString("base64url"), Buffer.alloc(76).toString("base64")
  ];
  for (const index of [0, 1, 2, 3, 4, 5, 70, 71, 72, 73, 74, 75]) {
    const bytes = Buffer.from(raw);
    bytes[index] ^= 1;
    invalid.push(bytes.toString("base64"));
  }
  const zero = Buffer.from(raw);
  zero.fill(0, 6, 70);
  invalid.push(zero.toString("base64"));
  const overflow = Buffer.from(raw);
  overflow.fill(255, 6, 70);
  invalid.push(overflow.toString("base64"));
  for (const config of invalid) {
    await assert.rejects(makeCard({ ...options, config }));
    await assert.rejects(issue({ card: resignCard({ config }) }));
  }
});

test("canonical encodings reject padding, whitespace and unused-bit aliases", async () => {
  const invite = await issue({ previousPem });
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  function alias(value) {
    const index = alphabet.indexOf(value.at(-1));
    return value.slice(0, -1) + alphabet[index + 1];
  }
  for (const field of ["sig", "previous", "rotation"]) {
    const value = invite[field];
    for (const bad of [value + "=", value + "\n", alias(value), "", null, 123]) {
      await assert.rejects(checkInvite({ ...invite, [field]: bad }));
    }
  }
  for (const field of ["origin", "sig"]) {
    const value = card[field];
    for (const bad of [value + "=", alias(value)]) {
      await assert.rejects(checkInvite({ ...invite, card: { ...card, [field]: bad } }));
    }
  }
});

test("strict own enumerable data fields at both levels", async () => {
  const invite = await issue();
  for (const nested of [false, true]) {
    const source = nested ? card : invite;
    const validate = value => checkInvite(nested ? { ...invite, card: value } : value);
    for (const field of Object.keys(source)) {
      const missing = { ...source };
      delete missing[field];
      await assert.rejects(validate(missing));
    }
    for (const invalid of [
      null, [], { ...source, extra: true },
      { ...source, [Symbol("extra")]: 1 },
      Object.create(source), Object.assign(Object.create({ extra: true }), source),
      Object.defineProperty({ ...source }, "hidden", { value: 1 }),
      Object.defineProperty({ ...source }, "v", { enumerable: false }),
      new Proxy({ ...source }, {})
    ]) {
      await assert.rejects(validate(invalid));
    }
    let accessed = false;
    const accessor = Object.defineProperty({ ...source }, "v", {
      enumerable: true,
      get() { accessed = true; return source.v; }
    });
    await assert.rejects(validate(accessor));
    assert.equal(accessed, false);
    assert.deepEqual(await validate(Object.assign(Object.create(null), source)), invite);
  }
  await assert.rejects(issue({ card: { ...card, extra: true } }));
});

test("issuing and verifying snapshot inputs before asynchronous verification", async () => {
  const mutableCard = { ...card };
  const pendingIssue = issue({ card: mutableCard });
  mutableCard.url = "https://changed.example";
  mutableCard.sig = change(mutableCard.sig);
  const invite = await pendingIssue;
  assert.deepEqual(invite.card, card);

  const input = structuredClone(invite);
  const pendingVerify = checkInvite(input);
  input.card.url = "https://changed.example";
  input.card.config = "";
  input.card = null;
  input.revision = 999;
  input.share = true;
  input.sig = "";
  const verified = await pendingVerify;
  assert.deepEqual(verified, invite);
  assert.throws(() => { verified.share = true; }, TypeError);
  assert.throws(() => { verified.card.url = ""; }, TypeError);
});
