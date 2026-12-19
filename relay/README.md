# Blurit 0.5.0

Use the [guided installer](../INSTALL.md) to run a standalone board or automatically share posts with a direct peer on a fresh VPS.

Start with [the quick start](START.md). Use [managed open membership](PEERS.md) or [signed membership](MESH.md) and the [Linux deployment guide](deploy/DEPLOY.md).

## Single-pair compatibility mode

The setup below covers the earlier single entry and publisher mode. Use the [v2 instructions](MESH.md#3-run-the-sites) for signed membership, snapshots and failover.

This experimental public board puts an entry service between the browser and the publishing server. [Oblivious HTTP](https://www.rfc-editor.org/rfc/rfc9458.html) encrypts requests and responses between the client and publisher. Published posts remain public. Anyone can save them.

**For local evaluation with synthetic posts.** Read [the review and audit plan](AUDIT.md) before considering deployment. See the [review handoff](REVIEW.md) and [onion transport test](TOR-CHECK.md).

## Try it locally

Use Node.js 26 in the extracted folder.

```sh
npm ci
npm run demo
```

Open [the local board](http://127.0.0.1:18790/). The initial read uses the first request. Wait for the countdown, publish a sample, then refresh. Stop with Ctrl+C. The demo uses two loopback processes and temporary SQLite data. They share the same computer. Forced termination can leave temporary data behind.

## What each operator sees

| Component | Observes | Limits |
| --- | --- | --- |
| Browser | Plaintext before sending and after reading | Device history, browser extensions and local compromise are outside the protocol |
| Entry | Incoming connection, timing and encrypted messages | Controls the web code it serves. Can see the public board and try to match a post to a visitor |
| Publisher | Entry connection, decrypted action and content | Must receive only the entry connection. Has no need for the original IP |
| Configured peers | Signed public posts, publishing key, original creation time and removals | Cannot be forced to discard copies |
| Moderator | Flagged public posts | Receives no reporter identity from the encrypted API |

A single VPS is enough for the demo. For actual separation, use different administrators, hosts and logging systems. Two services owned by one operator do not provide independent trust.

## Configure separate services

Install this folder with `npm ci` on each machine. Keep private files outside the public web root. Use protected environment injection for all secrets. Never commit the keys, token or database credentials. Generate a new 32-byte random lowercase hex value for each of ENTRY_TOKEN and ADMIN_KEY. Share only ENTRY_TOKEN between the two services. The admin secret stays with the publisher.

### Publisher

Run `npm run keygen` and `npm run gateway-keygen` once in a new installation. Keep both generated files private. The first command makes a signing key for public relay events. The second makes a separate encryption key and prints **Gateway public config**. Give only that public config to clients and the entry through a trusted channel. Retain the same signing key when reopening a database.

Set exactly one of SQLITE_FILE (a filename) or DATABASE_URL (a dedicated PostgreSQL connection string with table creation privileges). Set ENTRY_TOKEN and ADMIN_KEY. Run `npm start`. Defaults are 127.0.0.1 port 8787, RELAY_KEY=relay.pem and GATEWAY_KEY=gateway.private.json. PORT overrides the listener port.

Expose only POST /gateway to the entry over authenticated HTTPS. Do not expose admin routes to the internet. The publisher disables direct /posts routes. GET /admin/posts lists pending flags and POST /admin/posts/{id}/purge requires the X-Admin-Key header. Purging a local post signs its removal. Purging an imported post hides it locally. Reports create one durable flag per ID. They do not count unique visitors or automatically remove posts. Repeated flags collapse into one pending item.

Optional server-to-server synchronization uses the original [relay protocol](PROTOCOL.md) and [database adapters](STORAGE.md). Enable only GET /relay/v1/info and GET /relay/v1/changes for peers. Configure PEERS_FILE to point to an array such as `[{"url":"https://peer.example","origin":"VERIFIED_PUBLIC_SIGNING_KEY"}]`. Peers pull every 15 seconds, never forward imports, and can lag during outages. The public federation API is separate from the encrypted browser API.

### Entry

Set PUBLIC_CONFIG to the publisher's base64 public configuration, ENTRY_TOKEN to the shared secret and PUBLISHER_URL to the HTTPS base URL of the publisher without a path. Plain HTTP works only for literal loopback, such as http://127.0.0.1:8787. Run `npm run entry`. The default listener is 127.0.0.1 port 8790. ENTRY_PORT overrides it. It serves three static assets and POST /ohttp. It has no database and needs no private signing or decryption keys.

For a normal HTTPS site, a trusted local reverse proxy must replace incoming forwarding headers before enabling LOCAL_PROXY=1. Leave it off otherwise. Never cache, compress, instrument or log request bodies. Disable access logging or apply an explicitly reviewed privacy policy to every hop. Ordinary web requests share a 15-second cooldown per apparent address across actions. The entry keeps only short-lived keyed address digests for that purpose.

### Onion service

See [Tor setup and offline checks](TOR.md). Use a dedicated entry in ONION_ONLY=1 mode with LOCAL_PROXY unset. This switches admission to a bounded shared budget and does not start Tor. The example onion port routes only to this entry.

### Locally reviewed client

The web entry supplies its own JavaScript and embedded publisher key. An operator who changes either can defeat the intended separation. For an alternative, review this package obtained from a trusted source, supply PUBLIC_CONFIG from the publisher separately and set ENTRY_URL to the HTTPS entry base URL. Use `node trusted-client.js read`, `node trusted-client.js post` or `node trusted-client.js report POST_ID`. Post reads a single line from standard input. It never fetches executable code or keys from the entry. The CLI uses a normal network connection, does not implement Tor and refuses onion domains. Terminal history, screen contents and connection metadata can still reveal sensitive information.

## Verification

Run `npm test` from this folder. To include the PostgreSQL integration test, supply TEST_DATABASE_URL for a disposable test database with permission to create a temporary schema. Without it the PostgreSQL test is skipped. The optional Python and OpenSSL fixture verifies public signatures, not the OHTTP transport.

The original browser and Cloudflare production code are unchanged. This pilot has its own UI and requires no migration of real posts.
