import { createECDH, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openCardPayload, openFromCards } from "./open-network.js";

const usage = `Usage:
  node open-operator.js card NETWORK PUBLISHER_URL ENTRY_URL OUT.json
  node open-operator.js follow OUTDIR cardA.json [cardB.json ...]`;

async function readJson(path) {
  const bytes = await readFile(path);
  if (bytes.length > 65_536) throw new Error(`Oversized JSON file: ${path}`);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

function writeJson(path, value) {
  return writeFile(path, JSON.stringify(value, null, 2) + "\n", {
    encoding: "utf8", flag: "wx", mode: 0o600
  });
}

function gatewayConfig({ secret, pub }) {
  if (typeof secret !== "string" || typeof pub !== "string")
    throw new Error("Expected gateway secret and pub");
  const privateKey = Buffer.from(secret, "base64");
  const publicKey = Buffer.from(pub, "base64");
  if (privateKey.length !== 32 || privateKey.toString("base64") !== secret ||
      publicKey.length !== 65 || publicKey.toString("base64") !== pub ||
      publicKey[0] !== 4)
    throw new Error("Invalid gateway key encoding");

  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(privateKey);
  if (!ecdh.getPublicKey().equals(publicKey))
    throw new Error("Gateway public and private keys do not match");

  // RFC 9458 key configuration list with one 74-byte configuration.
  // Key ID 1, P-256, HKDF-SHA256, AES-128-GCM.
  return Buffer.concat([
    Buffer.from("004a010010", "hex"),
    publicKey,
    Buffer.from("000400010001", "hex")
  ]).toString("base64");
}

async function makeCard([network, url, entry, out]) {
  const pem = await readFile(process.env.RELAY_KEY || "relay.pem", "utf8");
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519")
    throw new Error("Expected an Ed25519 relay private key");
  const origin = createPublicKey(key).export({ format: "jwk" }).x;
  const config = gatewayConfig(await readJson(
    process.env.GATEWAY_KEY || "gateway.private.json"));
  const card = { v: 3, network, origin, url, entry, config };
  card.sig = sign(null, openCardPayload(card), key).toString("base64url");

  const { directory } = await openFromCards([card]);
  await writeJson(out, directory.cards[0]);
  console.log(`Created ${out}\nOrigin ${origin}`);
}

async function follow([out, ...paths]) {
  const cards = await Promise.all(paths.map(readJson));
  const { trust, directory } = await openFromCards(cards);
  await mkdir(out, { mode: 0o700 });
  await writeJson(join(out, "trust.json"), trust);
  await writeJson(join(out, "directory.json"), directory);
  console.log(`Created ${out} with ${directory.nodes.length} followed origin(s)`);
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === "card" && args.length === 4) await makeCard(args);
  else if (command === "follow" && args.length >= 2 && args.length <= 17)
    await follow(args);
  else throw new Error(usage);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
