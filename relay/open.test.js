import test from "node:test";
import assert from "node:assert/strict";
import { createECDH, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  openCardPayload, openFromCards, openPayload, verifyOpenDirectory
} from "./open-network.js";

const CLI = fileURLToPath(new URL("./open-operator.js", import.meta.url));
const NETWORK = "public-board";
const EXPIRES = 8_640_000_000_000_000;

function makeCard(i, overrides = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const card = {
    v: 3,
    network: NETWORK,
    origin: publicKey.export({ format: "jwk" }).x,
    url: `https://publisher${i}.example`,
    entry: `https://entry${i}.example`,
    config: randomBytes(76).toString("base64"),
    ...overrides
  };
  card.sig = sign(null, openCardPayload(card), privateKey).toString("base64url");
  return card;
}

const a = makeCard(1), b = makeCard(2), c = makeCard(3);

async function fixture(cards = [a, b]) {
  return structuredClone(await openFromCards(cards, 0));
}

test("independent follow lists share a stable version and require no voters", async () => {
  const one = await fixture([a]);
  const two = await fixture([a, b]);
  const other = await fixture([b, c]);
  for (const { trust, directory } of [one, two, other]) {
    assert.equal(directory.v, 3);
    assert.equal(directory.version, 1);
    assert.equal(directory.issued, 0);
    assert.equal(directory.expires, EXPIRES);
    assert.deepEqual(trust, {
      mode: "open", network: NETWORK,
      origins: directory.nodes.map(n => n.origin)
    });
    assert.deepEqual(await verifyOpenDirectory(directory, trust, EXPIRES - 1), directory);
  }
  assert.notDeepEqual(openPayload(two.directory), openPayload(other.directory));
  await assert.rejects(verifyOpenDirectory(other.directory, two.trust));
  await assert.rejects(verifyOpenDirectory(one.directory, two.trust));
  await assert.rejects(verifyOpenDirectory(two.directory, one.trust));
  two.trust.origins.reverse();
  await verifyOpenDirectory(two.directory, two.trust);
});

test("canonical payloads bind every routing field independently of object order", async () => {
  const { directory } = await fixture([a]);
  const tuple = [a.origin, a.url, a.entry, a.config];
  const encode = data => new TextEncoder().encode(JSON.stringify(data));
  assert.deepEqual(openCardPayload(a),
    encode(["blurit/open-card/3", NETWORK, ...tuple]));
  assert.deepEqual(openPayload(directory),
    encode(["blurit/directory/3", NETWORK, 1, 0, EXPIRES, [tuple]]));
  assert.deepEqual(openCardPayload(Object.fromEntries(Object.entries(a).reverse())),
    openCardPayload(a));
  assert.ok(openPayload(directory) instanceof Uint8Array);
  const before = openPayload(directory);
  directory.nodes[0].entry = c.entry;
  assert.notDeepEqual(openPayload(directory), before);
});

test("signatures reject coordinated card and node substitutions", async () => {
  for (const field of ["origin", "url", "entry", "config"]) {
    const { directory, trust } = await fixture();
    directory.nodes[0][field] = directory.cards[0][field] = c[field];
    if (field === "origin") trust.origins[0] = c.origin;
    await assert.rejects(verifyOpenDirectory(directory, trust), /signature/i);
  }
  const { directory, trust } = await fixture();
  directory.network = trust.network = "other-board";
  for (const card of directory.cards) card.network = directory.network;
  await assert.rejects(verifyOpenDirectory(directory, trust), /signature/i);
  await assert.rejects(openFromCards([{ ...a, sig: b.sig }]), /signature/i);
  await assert.rejects(openFromCards([a, makeCard(4, { network: "other" })]));
});

test("rejects unexpected fields, missing opt-in, mismatches and invalid metadata", async () => {
  const mutations = [
    (d, t) => delete t.mode,
    (d, t) => { t.mode = "closed"; },
    (d, t) => { t.minimum = 1; },
    (d, t) => { t.origins[1] = t.origins[0]; },
    (d, t) => { t.origins[0] += "="; },
    (d, t) => { t.network = "unrelated"; },
    d => { d.v = 2; },
    d => { d.version = 2; },
    d => { d.issued = 1; },
    d => { d.expires--; },
    d => { d.signatures = []; },
    d => { d.nodes[0].extra = true; },
    d => { d.cards[0].secret = "unexpected"; },
    d => { d.cards[0].v = 2; },
    d => { d.cards[0].sig += "="; },
    d => { d.nodes[0].entry = c.entry; },
    d => { d.cards.reverse(); },
    d => { d.cards.pop(); },
    d => { delete d.nodes[0]; },
    d => { d.cards.extra = 1; },
    d => { d.nodes[Symbol("extra")] = 1; },
    d => { Object.setPrototypeOf(d.cards[0], { extra: true }); },
    d => { Object.defineProperty(d.nodes[0], "url", { get() { return a.url; } }); }
  ];
  const original = await fixture();
  for (const mutate of mutations) {
    const { directory, trust } = structuredClone(original);
    mutate(directory, trust);
    await assert.rejects(verifyOpenDirectory(directory, trust));
  }
  for (const now of [-1, 0.5, NaN, EXPIRES, Infinity])
    await assert.rejects(verifyOpenDirectory(original.directory, original.trust, now));
});

test("enforces list bounds, unique origins, configurations and all endpoint URLs", async () => {
  const cards = Array.from({ length: 17 }, (_, i) => makeCard(i));
  await openFromCards(cards.slice(0, 16));
  await assert.rejects(openFromCards([]));
  await assert.rejects(openFromCards(cards));
  await assert.rejects(openFromCards([a, a]));
  for (const overrides of [
    { config: a.config }, { url: a.url }, { entry: a.entry },
    { url: a.entry }, { entry: a.url },
    { url: "https://same.example", entry: "https://same.example" }
  ]) await assert.rejects(openFromCards([a, makeCard(9, overrides)]));
});

test("enforces network slugs and canonical encodings", async () => {
  for (const network of ["", "A", "-a", "a-", "a--b", "a_b", "a b", "a".repeat(65)])
    await assert.rejects(openFromCards([makeCard(4, { network })]));
  await openFromCards([makeCard(4, { network: "a".repeat(64) })]);
  for (const config of ["", randomBytes(75).toString("base64"),
    a.config.slice(0, -2), a.config.slice(0, -3) + "B=="])
    await assert.rejects(openFromCards([makeCard(4, { config })]));
  for (const origin of ["", a.origin + "=", a.origin.slice(0, -1) + "B"])
    await assert.rejects(openFromCards([{ ...a, origin }]));
  await assert.rejects(openFromCards([{ ...a, sig: a.sig.slice(0, -1) + "B" }]));
});

test("only uniform canonical HTTPS or explicit loopback HTTP origins", async () => {
  const local = makeCard(4, {
    url: "http://127.0.0.1:8080", entry: "http://127.0.0.1:8081"
  });
  await openFromCards([local]);
  await assert.rejects(openFromCards([local, a]));
  for (const url of [
    "http://public.example", "http://localhost:8000", "http://127.0.0.1:8000",
    "https://user@example.com", "https://example.com/", "https://example.com:443",
    "https://EXAMPLE.com", "https://example.com/path", "https://example.com?x",
    "https://example.com#x", "https://hidden.onion", "https://hidden.onion."
  ]) await assert.rejects(openFromCards([makeCard(4, { url })]));
});

test("verification snapshots inputs and deeply freezes the result", async () => {
  const { directory, trust } = await fixture();
  const expected = structuredClone(directory);
  const pending = verifyOpenDirectory(directory, trust);
  directory.nodes[0].url = c.url;
  directory.cards[0].sig = c.sig;
  trust.origins.length = 0;
  const verified = await pending;
  assert.deepEqual(verified, expected);
  for (const item of [verified, verified.nodes, verified.cards,
    ...verified.nodes, ...verified.cards]) assert.ok(Object.isFrozen(item));
  assert.throws(() => { verified.nodes[0].url = c.url; }, TypeError);
});

test("CLI creates public cards and verifies before exclusive output creation", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "blurit-open-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.RELAY_KEY;
  delete env.GATEWAY_KEY;
  const run = (...args) => execFileSync(process.execPath, [CLI, ...args], {
    cwd, env, stdio: "pipe", encoding: "utf8"
  });
  const read = async name => JSON.parse(await readFile(join(cwd, name), "utf8"));
  const write = (name, value) => writeFile(join(cwd, name), JSON.stringify(value));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ format: "pem", type: "pkcs8" });
  const gateway = createECDH("prime256v1");
  gateway.generateKeys();
  const keys = {
    secret: gateway.getPrivateKey().toString("base64"),
    pub: gateway.getPublicKey().toString("base64")
  };
  await writeFile(join(cwd, "relay.pem"), pem);
  await write("gateway.private.json", keys);

  const args = ["card", NETWORK, a.url, a.entry, "mine.json"];
  run(...args);
  const mine = await read("mine.json");
  assert.equal(mine.origin, publicKey.export({ format: "jwk" }).x);
  assert.deepEqual(Object.keys(mine).sort(),
    ["config", "entry", "network", "origin", "sig", "url", "v"]);
  assert.deepEqual(Buffer.from(mine.config, "base64"), Buffer.concat([
    Buffer.from("004a010010", "hex"), gateway.getPublicKey(),
    Buffer.from("000400010001", "hex")
  ]));
  assert.throws(() => run(...args));
  assert.deepEqual(await read("mine.json"), mine);

  await write("peer.json", b);
  run("follow", "mesh", "mine.json", "peer.json");
  const trust = await read("mesh/trust.json");
  const directory = await read("mesh/directory.json");
  assert.deepEqual(trust.origins, [mine.origin, b.origin]);
  await verifyOpenDirectory(directory, trust);
  assert.throws(() => run("follow", "mesh", "peer.json"));
  assert.deepEqual(await read("mesh/directory.json"), directory);

  await write("bad.json", { ...b, url: c.url });
  assert.throws(() => run("follow", "invalid", "bad.json"));
  await assert.rejects(readFile(join(cwd, "invalid")), { code: "ENOENT" });
  assert.throws(() => run("follow", "empty"));
  assert.throws(() => run("follow", "duplicates", "mine.json", "mine.json"));

  env.RELAY_KEY = "custom.pem";
  env.GATEWAY_KEY = "custom.json";
  await writeFile(join(cwd, env.RELAY_KEY), pem);
  await write(env.GATEWAY_KEY, keys);
  run("card", NETWORK, a.url, a.entry, "custom-card.json");
  assert.deepEqual(await read("custom-card.json"), mine);
  const other = createECDH("prime256v1");
  other.generateKeys();
  await write(env.GATEWAY_KEY, { ...keys, pub: other.getPublicKey().toString("base64") });
  assert.throws(() => run("card", NETWORK, a.url, a.entry, "broken.json"));
  await assert.rejects(readFile(join(cwd, "broken.json")), { code: "ENOENT" });
});
