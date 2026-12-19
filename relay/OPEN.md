# Blurit 0.4.0 open networks

This guide covers manual membership. For automatic two-way links on a fresh VPS see the [guided installer](../INSTALL.md). For one-way follows see [managed discovery](PEERS.md).

Open mode is an explicit, independent follow list. Each operator chooses which publisher keys to trust. There are no central voters, membership approvals or automatic peer additions.

Operators on the same network can follow different sets of peers. All open directories use version `1` so local membership changes remain interoperable.

## Create a public card

Use Node 26 and your existing relay Ed25519 private key and gateway P-256 key pair.

```sh
node open-operator.js card public-board https://publisher.example https://entry.example mine.json
```

The command reads `relay.pem` and `gateway.private.json` from the working directory. Set `RELAY_KEY` and `GATEWAY_KEY` to override their paths.

The gateway file must contain the `secret` and `pub` values produced by `newGatewayKey()`. The CLI checks that they form a matching key pair.

The network name must be a lowercase ASCII slug of at most 64 characters, such as `public-board` or `community-2`.

Use distinct canonical HTTPS origins without paths, trailing slashes, credentials, queries or fragments. Onion addresses are excluded.

For local testing, both endpoints may use explicit loopback HTTP ports.

```sh
node open-operator.js card local-board http://127.0.0.1:8080 http://127.0.0.1:8081 local.json
```

Share the public card. Keep both private key files secret.

## Follow operators

Obtain cards directly from operators you choose. Confirm each origin public key through an independent trusted channel and review both endpoint URLs before following.

```sh
node open-operator.js follow mesh mine.json alice.json bob.json
```

Include your own card when running a publisher that needs to appear in its local directory.

The command verifies all cards before creating the new `mesh` directory. It writes two files.

- `trust.json` contains the explicit open-mode selection, network name and pinned origin keys.
- `directory.json` contains the verified nodes and their signed cards.

The command accepts one to sixteen cards. All cards must belong to the same network. Origins, gateway configurations and endpoint URLs must be unique. A follow list cannot mix HTTPS and loopback HTTP.

Existing output directories and card files are never overwritten. The parent directory must already exist.

A valid self-signature establishes control of the signing key. It does not establish the operator's identity, endpoint ownership, reliability or privacy practices. Following a card authorizes its signed routing information for that origin.

## Run

Configure the relay's mesh loader and static client build to use the generated trust and directory files. Keep the two files together when deploying updates.

Start the publisher and entry in separate terminals.

```sh
npm start
```

```sh
npm run entry
```

No supervisor is required. The card and follow commands only generate configuration. They do not start services, contact peers or publish files.

## Change the follow list

Create a fresh output directory with the desired cards.

```sh
node open-operator.js follow mesh-next mine.json alice.json carol.json
```

Review the new files and deploy them together. Rebuild the static client when its embedded trust or directory changes.

To remove an operator, omit its card. To rotate an origin key, independently confirm the replacement key and explicitly follow the new card.

Open cards have no automatic expiry or revocation mechanism. Previously signed endpoint configurations can be replayed while their origin remains trusted. Remove compromised origin keys promptly.

## Wire format

The trust document has exactly three fields.

```json
{
  "mode": "open",
  "network": "public-board",
  "origins": ["<Ed25519 public key>"]
}
```

An open directory has exactly seven fields.

```json
{
  "v": 3,
  "network": "public-board",
  "version": 1,
  "issued": 0,
  "expires": 8640000000000000,
  "nodes": [
    {
      "origin": "<Ed25519 public key>",
      "url": "https://publisher.example",
      "entry": "https://entry.example",
      "config": "<gateway configuration>"
    }
  ],
  "cards": [
    {
      "v": 3,
      "network": "public-board",
      "origin": "<Ed25519 public key>",
      "url": "https://publisher.example",
      "entry": "https://entry.example",
      "config": "<gateway configuration>",
      "sig": "<Ed25519 signature>"
    }
  ]
}
```

Placeholders above represent encoded binary values.

- `origin` is a 32-byte Ed25519 public key in canonical unpadded base64url.
- `sig` is a 64-byte Ed25519 signature in canonical unpadded base64url.
- `config` is a 76-byte OHTTP gateway configuration list in canonical standard base64.

Cards correspond positionally to nodes. The directory must contain exactly the pinned origins. Pin order is immaterial.

Each card signs the UTF-8 encoding of the following compact JSON array, serialized with `JSON.stringify`.

```js
["blurit/open-card/3", network, origin, url, entry, config]
```

The directory fingerprint input uses a separate domain and preserves node order.

```js
["blurit/directory/3", network, version, issued, expires,
  nodes.map(n => [n.origin, n.url, n.entry, n.config])]
```

Signatures are excluded from the fingerprint. Membership and routing changes affect the fingerprint while the protocol version remains `1`.

## Integration

`open-network.js` uses browser-compatible Web Crypto and has no Node imports.

```js
import { verifyOpenDirectory, openPayload } from "./open-network.js";

const verified = await verifyOpenDirectory(directory, trust, Date.now());
const fingerprintInput = openPayload(verified);
```

`verifyOpenDirectory` returns a deeply frozen copy after validating the complete pinned list and every signature. It rejects unknown fields, malformed keys, duplicate endpoints, mixed transports and substituted routing information.

Dispatch verification to this module only when `trust.mode === "open"`. Dispatch directory fingerprint serialization to `openPayload` when `doc.v === 3`.

`openFromCards(cards)` constructs trust from explicitly selected cards. Reserve it for deliberate local enrollment. Never use it to derive trust from downloaded directories or peer advertisements.

Existing quorum directories retain their separate verification and discovery rules.

## Tests

```sh
node --test open.test.js
```

The tests cover independent follow lists, canonical payloads, signature substitutions, strict document validation, endpoint restrictions, immutable verification results, gateway key matching and exclusive CLI output creation.
