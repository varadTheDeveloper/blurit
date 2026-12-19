# Blurit deployment for separate roles

For the 0.5.0 combined open pilot see [managed sites](../PEERS.md). This guide describes the separate 0.4-compatible services.

Run one entry and one publisher per pair, preferably on separate Linux hosts with independent operators. Each host needs Node.js 26 at `/usr/bin/node`, systemd 253 or newer and a current Caddy 2 release.

Caddy accepts public HTTPS traffic. Node listens on IPv4 loopback. The browser client can run on an entry or a separate static host such as GitHub Pages.

## 1. Choose a network mode

| | Open | Signed |
| --- | --- | --- |
| Membership | Locally pinned publisher identities | Majority-approved directory |
| Publishers | 1–16 | 2–16 |
| Membership updates | Manual review and replacement | Signed directory discovery |
| Server `SEEDS_FILE` | Omit | Required |
| Launch | Direct role server | `network-run.js` supervisor |
| Directory expiry | Fixed far-future timestamp | Renew before expiry |

Choose **open** for independently maintained follow lists. Choose **signed** for a shared membership policy with 3–9 independent voters. Both modes verify network data and support signed public snapshot exchange.

An entry can observe connection addresses and timing. A publisher can read submitted text. Frontend hosts can observe visits. Collusion, traffic analysis, malicious clients and identifying text can compromise anonymity. Public posts may be copied permanently.

Synchronize clocks and arrange moderation, incident response, protected backups and key rotation before opening the board.

## 2. Install the release

Build a reviewed release in a clean, unprivileged staging directory on the target operating system and architecture.

```sh
/usr/bin/node --version
systemctl --version
caddy version
npm ci
npm test
```

Install the application and dependencies under `/opt/blurit`. Keep runtime esbuild dependencies and executable permissions. Exclude development databases, `.git`, private keys, environment files and build credentials.

Run as root on each host.

```sh
chown -R root:root /opt/blurit
chmod -R go-w /opt/blurit
install -o root -g root -m 0644 \
  /opt/blurit/deploy/blurit@.service \
  /etc/systemd/system/blurit@.service
systemctl daemon-reload
```

Set `role=entry` on the entry host and `role=publisher` on the publisher host. Keep these shell variables available for subsequent steps.

```sh
role=entry
account="blurit-$role"
config="/etc/blurit/$role"
state="/var/lib/blurit-$role"

useradd --system --user-group --no-create-home \
  --home-dir /nonexistent --shell /usr/sbin/nologin "$account"

install -d -o root -g root -m 0755 /etc/blurit
install -d -o root -g "$account" -m 0750 "$config"
install -d -o "$account" -g "$account" -m 0700 "$state"
install -o root -g "$account" -m 0640 \
  "/opt/blurit/deploy/$role.env.example" \
  "/etc/blurit/$role.env"
```

Skip `useradd` for an existing dedicated account. Keep login users and Caddy outside both service groups. Each role needs its own writable state directory.

## 3. Generate keys and configure the pair

Generate publisher keys once on the publisher host in a protected environment.

```sh
cd /opt/blurit
umask 077
RELAY_KEY=/etc/blurit/publisher/relay.pem \
  /usr/bin/node server.js keygen
GATEWAY_KEY=/etc/blurit/publisher/gateway.private.json \
  /usr/bin/node server.js gateway-keygen

chown root:blurit-publisher \
  /etc/blurit/publisher/relay.pem \
  /etc/blurit/publisher/gateway.private.json
chmod 0640 \
  /etc/blurit/publisher/relay.pem \
  /etc/blurit/publisher/gateway.private.json
```

Record the public publisher origin and gateway configuration. Verify both independently before sharing them.

Generate separate random `ENTRY_TOKEN` and `ADMIN_KEY` values using a password manager or `openssl rand -hex 32` twice in a private terminal. Share only `ENTRY_TOKEN` with the matching entry over an authenticated confidential channel.

Edit `/etc/blurit/entry.env` and `/etc/blurit/publisher.env` on their respective hosts. Preserve ownership and mode `0640`.

### Environment file syntax

- Use one literal `NAME=value` per line. Blank lines and full-line `#` comments are allowed.
- Omit unused variables entirely. Empty values, duplicate names, quoting, whitespace in values, substitutions, escaping and inline comments are rejected.
- Use 64 lowercase hexadecimal characters per secret.
- Use canonical HTTPS origins without paths, trailing slashes, credentials, queries or fragments.
- Leave `PEERS_FILE` and `ONION_ONLY` unset. The unit sets `NODE_ENV=production`.
- Replace every placeholder below with the actual value.

### Entry

```ini
ENTRY_PORT=8790
LOCAL_PROXY=1
ENTRY_TOKEN=REPLACE_WITH_PAIR_TOKEN
PUBLISHER_URL=https://publisher-a.example
PUBLIC_CONFIG=REPLACE_WITH_PUBLIC_GATEWAY_CONFIG
FRONTEND_ORIGINS=https://your-account.github.io,https://board.example
TRUST_FILE=/etc/blurit/entry/trust.json
DIRECTORY_FILE=/var/lib/blurit-entry/directory.json
```

`PUBLIC_CONFIG` is the canonical padded base64 encoding of the publisher's 76-byte gateway configuration. Its publisher URL and configuration must match one directory record. Verify that record's entry hostname separately.

To allow the portable client, add the exact loopback origin `http://127.0.0.1:18888` only if you wish to permit software running on users’ machines to access this entry. List approved frontend origins without spaces. GitHub Pages project paths do not belong in this list. All projects sharing a Pages origin have the same browser privileges.

### Publisher

```ini
PORT=8787
ENTRY_TOKEN=REPLACE_WITH_PAIR_TOKEN
ADMIN_KEY=REPLACE_WITH_INDEPENDENT_ADMIN_KEY
RELAY_KEY=/etc/blurit/publisher/relay.pem
GATEWAY_KEY=/etc/blurit/publisher/gateway.private.json
TRUST_FILE=/etc/blurit/publisher/trust.json
DIRECTORY_FILE=/var/lib/blurit-publisher/directory.json
SQLITE_FILE=/var/lib/blurit-publisher/board.sqlite
```

Use exactly one database setting. SQLite creates its database under the service's restrictive umask. Keep its WAL, shared-memory and journal files together on persistent local storage.

For PostgreSQL, remove `SQLITE_FILE` and supply a dedicated database URL.

```ini
DATABASE_URL=postgresql://blurit:ENCODED_PASSWORD@db.example:5432/blurit?sslmode=verify-full
```

Percent-encode reserved credential characters. The checker accepts only the `sslmode=verify-full` query parameter. Use a restricted database account, a trusted certificate chain and verified hostname checking. Disable statement logging and parameter capture.

Keep credentials out of command arguments, Git, CI artifacts, screenshots and shell history. Privileged administrators and processes sharing a service identity may read its environment.

## 4. Prepare the network

Complete the subsection for your chosen mode.

### Open network

Each operator chooses the publishers to follow. Obtain a signed version 3 card from each publisher, including your own. Authenticate the publisher identities and endpoints independently before accepting them.

A card contains exactly these fields.

```json
{
  "v": 3,
  "network": "my-board",
  "origin": "PUBLISHER_PUBLIC_KEY_BASE64URL",
  "url": "https://publisher-a.example",
  "entry": "https://entry-a.example",
  "config": "PUBLIC_GATEWAY_CONFIG_BASE64",
  "sig": "CARD_SIGNATURE_BASE64URL"
}
```

The network name uses lowercase letters and digits separated by single hyphens, up to 64 characters. The origin is a 32-byte Ed25519 public key and the signature is 64 bytes, both encoded as unpadded base64url.

Collect the reviewed cards in a JSON array named `cards.json`. Compile the trust file and directory using the release's `openFromCards()` function. Run this from a fresh, private working directory containing `cards.json`.

```sh
umask 077
/usr/bin/node --input-type=module <<'JS'
import {readFileSync, writeFileSync} from 'node:fs';
import {openFromCards} from '/opt/blurit/open-network.js';

const cards = JSON.parse(readFileSync('cards.json', 'utf8'));
const {trust, directory} = await openFromCards(cards);
for (const [name, value] of Object.entries({trust, directory})) {
  writeFileSync(`${name}.json`, JSON.stringify(value) + '\n', {
    flag: 'wx',
    mode: 0o600
  });
}
JS
```

The generated trust file has this shape.

```json
{
  "mode": "open",
  "network": "my-board",
  "origins": ["PUBLISHER_PUBLIC_KEY_BASE64URL"]
}
```

The generated directory has `v=3`, `version=1`, `issued=0`, `expires=8640000000000000`, and matching `nodes` and `cards` arrays.

Verification requires the complete pinned origin set, valid card signatures, one network, unique endpoints and unique gateway configurations. The public deployment checker requires HTTPS.

Omit `SEEDS_FILE` from both server environments. Install the direct-launch overrides in section 6.

Open membership changes require deliberate local updates. A valid card signature proves control of the signing key. You remain responsible for deciding whom to trust. Old cards have no automatic rotation or practical expiry.

### Signed network

Follow [MESH.md](../MESH.md) to prepare voter pins, inspect the membership draft, collect majority signatures and combine a current directory. Keep voting keys and signing journals offline.

Add the appropriate line to each server environment.

Entry:

```ini
SEEDS_FILE=/etc/blurit/entry/seeds.json
```

Publisher:

```ini
SEEDS_FILE=/etc/blurit/publisher/seeds.json
```

Server seeds identify **publishers**. A simple `seeds.json` is an array of publisher origins.

```json
["https://publisher-a.example","https://publisher-b.example"]
```

Alternatively, use an object containing both `urls` and `dns`.

```json
{
  "urls": ["https://publisher-a.example"],
  "dns": ["seeds.example"]
}
```

The parser allows up to 16 distinct URLs and eight distinct DNS names, with at least one seed overall. Explicit URLs must belong to the installed directory. DNS-only configurations use `"urls":[]` and require a trusted existing directory. Keep explicit fallback URLs for resilience.

A discovery TXT record has this form.

```text
blurit-v2=https://publisher-b.example
```

DNS answers are restricted to HTTPS publisher origins in the verified prior directory. DNS cannot authorize a new publisher. DNS queries may disclose discovery activity to the resolver.

Use the default supervisor launch in section 6.

## 5. Install network files and check offline

From the directory containing the reviewed `trust.json` and `directory.json`, run as root on each host using the variables from section 2.

```sh
install -o root -g "$account" -m 0640 \
  trust.json "$config/trust.json"
install -o "$account" -g "$account" -m 0600 \
  directory.json "$state/directory.json"
```

For signed networks only, also install the publisher seeds.

```sh
install -o root -g "$account" -m 0640 \
  seeds.json "$config/seeds.json"
```

Never share a writable directory cache between services.

Run the checker as the actual service account.

```sh
cd /opt/blurit
runuser -u "$account" -- /usr/bin/node \
  deploy/check.js "$role" "/etc/blurit/$role.env"
```

Expected command syntax:

```text
node deploy/check.js entry /etc/blurit/entry.env [--service]
node deploy/check.js publisher /etc/blurit/publisher.env [--service]
```

The checker detects open mode from `trust.mode`, verifies the directory through `loadMesh()`, checks permissions and validates role-specific keys and membership. Signed mode also parses seeds and warns within 24 hours of directory expiry.

Systemd supplies `--service` to check the production environment, exact environment file path and agreement between managed variables and the file. This includes the absence of unused settings.

The checker performs no DNS discovery, database connection, listener startup or file creation. It cannot verify live TLS, matching tokens across hosts, DNS answers, secret randomness, browser behavior or database connectivity.

## 6. Select the systemd launch command

### Signed network

The template runs the supervisor by default.

```text
/usr/bin/node /opt/blurit/network-run.js entry
/usr/bin/node /opt/blurit/network-run.js publisher
```

Leave `ExecStart` unchanged. Remove any previous direct-launch override when switching back to signed mode.

### Open network

Create an instance-specific override on each host. Keep the inherited `ExecStartPre` checker and hardening settings.

On the entry host, run `systemctl edit blurit@entry.service` and enter:

```ini
[Service]
ExecStart=
ExecStart=/usr/bin/node /opt/blurit/entry-server.js
```

On the publisher host, run `systemctl edit blurit@publisher.service` and enter:

```ini
[Service]
ExecStart=
ExecStart=/usr/bin/node /opt/blurit/server.js
```

The empty assignment clears the inherited supervisor command. Both direct servers load the locally verified network configuration.

For either mode, reload and inspect the effective launch configuration.

```sh
systemctl daemon-reload
systemctl show "blurit@$role.service" \
  -p ExecStartPre -p ExecStart
```

Confirm the selected launch command matches the trust mode. The offline checker validates configuration independently of systemd's launch selection.

## 7. Configure HTTPS

Copy `deploy/Caddyfile` to `/etc/caddy/Caddyfile` on each dedicated host. Retain the global settings, snippets and only the applicable site block.

Replace example hostnames and the publisher gateway IP allowlist with the paired entry's actual fixed egress addresses. Remove unused address families. Shared or changing egress addresses require a separately authenticated network arrangement.

| Host | Public route | Methods |
| --- | --- | --- |
| Entry | `/`, `/app.js`, `/style.css` | GET, HEAD forwarded |
| Entry | `/relay/v2/directory` | GET, OPTIONS |
| Entry | `/ohttp` | POST, OPTIONS |
| Publisher | `/relay/v2/directory` | GET |
| Publisher | `/relay/v2/snapshot/<origin>` | GET |
| Publisher | `/gateway` | POST from the paired entry |

The application handles CORS, including directory discovery and OHTTP preflights. It permits configured frontend origins and valid directory entry origins. Caddy forwards the browser's `Origin` and preflight headers unchanged. Avoid adding proxy-level CORS headers or generic OPTIONS responses.

Exact URI matching rejects query strings and alternate spellings. Snapshot origins are 43-character unpadded base64url strings. The entry body limit is 4,224 bytes and the publisher gateway limit is 1 MB.

The gateway IP restriction supplements bearer-token authentication. Preserve `Authorization` on `/gateway`. Keep `/admin` inaccessible through the public proxy.

Expose TCP 80 and 443, optionally UDP 443 for HTTP/3, and separately restricted management access. Keep 8787 and 8790 private. These templates assume direct connections to Caddy. A CDN or additional reverse proxy changes the client-address trust boundary.

```sh
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
systemctl enable caddy
systemctl restart caddy
```

The dedicated Caddy configuration disables the administration endpoint and discards runtime logs globally. Validate before restarting. Packaged reload commands that depend on the administration API will fail.

## 8. Start and inspect services

Start the publisher first, followed by its paired entry on the other host.

```sh
systemctl enable --now "blurit@$role.service"
systemctl is-active "blurit@$role.service"
journalctl -u "blurit@$role.service" -n 30 --no-pager
ss -ltn
```

Confirm Node listens only on `127.0.0.1:8787` or `127.0.0.1:8790`.

The unit uses systemd journal filters to retain fixed-format preflight results, rejection labels and expiry warnings. Other application output is suppressed. Systemd lifecycle and exit-status messages remain available.

Verify that the installed systemd supports `LogFilterPatterns=` before deployment. An unsupported directive may be ignored, exposing unfiltered output. Restrict journal access and retention. Avoid access logs, request dumps, database parameter capture, proxy debugging and external error-reporting services. Review infrastructure telemetry separately.

A running supervisor may have a paused or failed child. Monitor actual HTTPS routes and signed directory expiry independently. Keep monitoring results aggregate and use synthetic test data.

Use restricted local administration or an authenticated SSH tunnel to the publisher loopback listener. Never put `ADMIN_KEY` in a URL.

## 9. Publish a static frontend

Build from the same reviewed release using public files only. Place the verified `trust.json` and `directory.json` in `public/`.

The static build uses a separate `public/entry-seeds.json` containing **entry origins** in both modes.

```json
["https://entry-a.example","https://entry-b.example"]
```

Choose entries from the intended directory and an approved preferred entry.

```sh
npm ci
TRUST_FILE="$PWD/public/trust.json" \
DIRECTORY_FILE="$PWD/public/directory.json" \
SEEDS_FILE="$PWD/public/entry-seeds.json" \
ENTRY_URL=https://entry-a.example \
node static-build.js dist
```

Use a fresh output directory and inspect its contents. Publish only `dist` through GitHub Pages or another HTTPS static host.

For GitHub Pages, publish the contents at the artifact root, enable HTTPS and verify assets load under the project path. Configure the Pages origin on each entry. Prefer a dedicated account or custom domain to limit shared-origin privileges.

Keep private keys, tokens, databases and server environment files outside the frontend build. Rebuild when embedded trust, membership, expiry or preferred routes change. Static hosts control their own caching and visit telemetry.

## 10. Verify and maintain

Test an approved frontend's directory discovery through the entry.

```sh
curl -i https://entry-a.example/relay/v2/directory \
  -H 'Origin: https://board.example'

curl -i -X OPTIONS https://entry-a.example/relay/v2/directory \
  -H 'Origin: https://board.example' \
  -H 'Access-Control-Request-Method: GET'

curl -i -X OPTIONS https://entry-a.example/ohttp \
  -H 'Origin: https://board.example' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: Content-Type'
```

Expect a directory response with HTTP 200, preflight responses with HTTP 204 and the exact allowed origin in `Access-Control-Allow-Origin`. Repeat with an unapproved origin and confirm rejection without browser access permission.

Also verify:

- Entry assets load with caching disabled.
- Spoofed forwarding headers cannot control the entry's rate-limit address.
- Publisher directory and valid snapshot requests succeed.
- Unknown routes, `/admin`, unexpected methods and query-string variants are blocked.
- The gateway rejects unapproved source addresses and invalid pair tokens.
- External clients cannot connect directly to Node.
- Publishing, reading, reporting, expiry and signed removal propagation work.
- Recovery preserves the publisher identity and database.

**Open maintenance.** Review replacement cards and regenerate the complete follow list. Stop the direct service, install the updated trust and directory files together, rerun the checker and restart. Repeat for each affected role and rebuild static frontends. Operators can maintain different lists. Following another publisher does not guarantee reciprocal following or complete propagation.

**Signed maintenance.** Renew well before expiry. The signed workflow drafts six-day directories and accepts at most seven days. Increase the version, repeat independent inspection and majority signing, and distribute the verified replacement. The supervisor periodically discovers updates and restarts its child when membership changes.

A missing, invalid or expired signed directory prevents startup. Stop the supervisor before manually replacing a cache. Preserve ownership, avoid live cache locks and prevent version rollback. Check that a discovery outage preserves the current valid directory.

Validate the templates and browser behavior on a staging pair before accepting public traffic.
