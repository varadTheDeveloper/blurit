# Blurit 0.4.0 | Signed membership mode

**Local pilot.** Use synthetic posts. The original website and production database are untouched. This guide covers the v2 mesh. The [older setup](README.md) also works for a single pair of servers.

## See it work

Use Node.js 26 in this directory. Run these commands in a terminal.

```sh
npm ci
npm run mesh
```

1. Open [site A](http://127.0.0.1:19790/). Its first read takes a few seconds. Wait for the 15-second cooldown, then publish a test sentence.
2. Wait about 20 seconds for [B](http://127.0.0.1:19791/) and [C](http://127.0.0.1:19792/) to copy the post. Type `down A` in the running terminal.
3. Click **Refresh inside the board** on the already open A page. It should switch to B and show the signed post. Browser reload would need to download the page from the offline site. If starting from scratch, open B or C directly.
4. Within two minutes of A's last signed update, its posts become unavailable until it returns. B and C can still publish. Type `up A`, wait for synchronization, and refresh. Type `exit` to remove the temporary network.

The demo uses six local services, three temporary SQLite databases, three signing authorities and fresh keys on the same computer. Publishers use ports 19787–19789. The demo simulates independent roles. Forced termination may leave temporary data. For an automated version, stop the demo and run `npm run check-mesh`.

## Who knows what?

```text
Browser ── encrypted action ──> Entry A ── encrypted action ──> Publisher A
                                                                 ↕
                                             signed public posts and removals
                                                    ↙                   ↘
                                               Publisher B         Publisher C
```

* **Entry** sees a connection and timing. A normal HTTPS entry can see the visitor's IP. It batches and shuffles encrypted actions every five seconds. The ordinary rate limiter uses short-lived address digests. An operator or reverse proxy can still keep logs.
* **Publisher** decrypts the action. It receives the entry's connection. It signs published text with its own key. A signature proves which publisher vouched for the post. It says nothing about the real name of the author.
* **Everyone** can read, save or repost public messages. The app requires no user account or global user ID. There is no private chat, blockchain or permanent public history in this design.

One VPS can simulate the whole network. For real separation use different operators, machines and logging systems for the entry and publisher, and separate operators for the other sites and voters. Hosting all roles yourself leaves one point of control and failure.

[Oblivious HTTP](https://www.rfc-editor.org/rfc/rfc9458.html) protects the action on the trip through an honest entry. Requests use 4,224 bytes at the entry and mesh responses have 49,152-byte padded inner bodies. Timing, rare phrases, a small audience, colluding operators or compromised client software can still identify visitors. An entry also supplies the browser code and its initial trust keys. A malicious entry can change both. Verify a local client and its keys independently for sensitive testing.

**Route choice.** On public sites, a read stays on one entry by default. The user can opt into directory lookups across configured entries and one alternate on a read failure. That additional entry can see the connection. The loopback demo enables switching for the exercise. [Open A in single-entry mode](http://127.0.0.1:19790/#single) to disable it before the first read. After switching, later actions use the new route. Writes and reports are never retried automatically. Read before resubmitting an unconfirmed post. A different site may not have received it yet. Onion mode stays on the original entry. See [Tor setup](TOR.md) for offline configuration. The [live onion smoke test](TOR-CHECK.md) covers the transport. Tor Browser UI testing is separate.

## Who can delete a post?

Imagine you post through A. B and C display copies while they can verify A's signature and a recent signed list of its posts.

| Action | Effect on the cooperating sites |
| --- | --- |
| A's moderator purges A's post | A replaces its text with a signed removal. B and C apply the removal during sync. B can also pass that signed removal to C if A goes offline. |
| B's moderator hides A's post | B stops showing it. A and C can still show it. B withholds a full snapshot that contains locally hidden text. |
| A stops working | A mirror can pass on the last signed snapshot until it expires. It cannot renew A's signature. A's posts then disappear from verified feeds until A supplies fresh evidence. |
| The post reaches its lifetime | Honest sites stop showing it within 48 hours of the rounded creation time. A cleanup task runs every minute. |

A report goes to the receiving publisher's moderator. Reports do not trigger automatic deletion. For browser posts in network mode, open **deletion receipts** and use the receipt to request a signed removal from the original publisher. For operator commands see [the publisher instructions](README.md#publisher). A browser may show an old copy until the signed proof expires, up to two minutes plus the next display check. The page checks every ten seconds and when brought back into view. Refresh to obtain a new copy. No software here can erase screenshots, independent archives, backups or a dishonest operator's copies. Database cleanup does not guarantee forensic erasure.

## Setting up an independent test network

Each network uses 2–16 publishers. Each publisher has its own entry. A separate group of 3–9 voters approves the server list. A strict majority must sign each version. For three voters, two signatures suffice. Voters approve membership only. Each publisher controls its own posts. Anyone can start a separate network, but joining this one requires approval.

### 1. Prepare identities

Install with `npm ci` on each machine. Keep every private file outside public web roots. Keep clocks synchronized. Use UTF-8 JSON without a byte order mark.

* On **each publisher**, run `npm run keygen` and `npm run gateway-keygen` once. Protect `relay.pem` and `gateway.private.json`. Share only the printed public origin and gateway configuration. Use fresh keys per publisher and network.
* On **each voter's own offline machine**, run `node operators.js keygen voter.pem` once. Each voter keeps their own private file and signing journal. Compare the printed public keys over a separately authenticated channel.
* Create `trust.json` with the same verified pins for all participants. The minimum is the earliest directory version accepted by a new installation. Raise it as updates are distributed. Changing voter keys requires distributing and verifying new pins separately.

```json
{"network":"blurit-test","minimum":1,"keys":["VOTER_A","VOTER_B","VOTER_C"]}
```

Prepare `nodes.json`. Replace all placeholders with the actual public values. The public origin is the Ed25519 public key in base64url. The public gateway configuration uses ordinary base64. Use unique HTTPS origins without trailing slashes. Literal HTTP loopback ports are allowed only in an entirely local network.

```json
[
  {"origin":"PUBLIC_KEY_A","url":"https://publisher-a.example","entry":"https://entry-a.example","config":"PUBLIC_CONFIG_A"},
  {"origin":"PUBLIC_KEY_B","url":"https://publisher-b.example","entry":"https://entry-b.example","config":"PUBLIC_CONFIG_B"}
]
```

### 2. Approve a directory

A coordinator creates one draft and shares the same bytes with all voters.

```sh
node operators.js draft trust.json nodes.json 1 draft.json
node operators.js inspect trust.json draft.json
```

Each voter independently inspects the draft. Check network, version, expiry, every URL, operator and key. Compare the SHA-256 digest. In PowerShell, voter A then runs the commands below. Voter B repeats with their own private key and a separate output name `vote-b.json`.

```powershell
$env:APPROVE_SHA256='REPLACE_WITH_INSPECTED_DIGEST'
node operators.js sign trust.json draft.json voter.pem vote-a.json
Remove-Item Env:APPROVE_SHA256
```

The voter tool stores a local digest beside the key and refuses conflicting votes for that network version. Keep the journal with the key. It cannot prevent a dishonest voter from using a copy elsewhere. The coordinator collects only the votes.

```sh
node operators.js combine trust.json draft.json directory.json vote-a.json vote-b.json
node operators.js verify trust.json directory.json
```

Use new output names for each revision. Signing and drafting refuse to overwrite files. Distribute the verified directory to bootstrap the sites. No voter private keys belong on the online servers.

### 3. Run the sites

Each service needs `TRUST_FILE`, its own writable `DIRECTORY_FILE` initialized with the signed directory, and `SEEDS_FILE` pointing to a JSON array of trusted publisher URLs, for example `["https://publisher-a.example","https://publisher-b.example"]`. Unset `PEERS_FILE`. Supply environment variables through a protected service configuration. Generate a random 32-byte lowercase hex `ENTRY_TOKEN` for each pair and share it only between that publisher and entry.

| Role | Additional settings | Start command |
| --- | --- | --- |
| Publisher | Distinct random `ADMIN_KEY`, `RELAY_KEY` and `GATEWAY_KEY` paths, either `SQLITE_FILE` or `DATABASE_URL` for a fresh dedicated database. Default port 8787. | `npm run publisher` |
| Entry | `PUBLISHER_URL` and `PUBLIC_CONFIG` must match that publisher's directory record. Default `ENTRY_PORT` is 8790. | `npm run network-entry` |

Use a local HTTPS reverse proxy for the loopback listeners. On the publisher expose only `GET /relay/v2/directory` and `GET /relay/v2/snapshot/{origin}` publicly. Restrict `POST /gateway` to the paired entry. Keep `/admin` private. On the entry, serve `/`, `/app.js`, `/style.css` and `/ohttp` including cross-origin preflight for approved entries. Disable logging of sensitive traffic and caching. Enable `LOCAL_PROXY=1` only behind a trusted local proxy that replaces forwarding headers. For an onion alternative, dedicate a separate entry process to `ONION_ONLY=1` with no `LOCAL_PROXY` and the same signed publisher configuration.

**Renew before expiry.** Drafts last six days. The protocol allows at most seven. For renewal, increase the version, repeat approval and install the verified file on at least one reachable publisher, preferably several. Stop that supervisor before replacing its cache and restart it afterwards. Other supervisors check seeds about once per minute. They verify the signatures, update their caches atomically, restart on a new version and warn within one day of expiry. They can use an unexpired cached directory during discovery failure. An expired directory pauses service. Reload open browser tabs after rotation. Keep multiple seed addresses and bookmark additional entries for first-load outages.

To refresh a separate client cache manually, run `node operators.js discover trust.json seeds.json cache.json`. Discovery chooses the highest valid version it sees, detects conflicting valid payloads for the same version and refuses to downgrade its cache. A seed can withhold newer versions. Protect local files from rollback. After an interrupted refresh, check for a stale cache lock and ensure no process is writing before recovering.

### 4. Test an independently obtained client

Set `TRUST_FILE` and `DIRECTORY_FILE` to locally verified files. Set `ENTRY_URL` to one approved entry to keep using it across invocations. Without that setting the CLI selects an entry randomly each time. Set `STAY_ON_ENTRY=1` with `ENTRY_URL` to require a fixed route. Set `ALLOW_SWITCH=1` only if you consent to an alternate on read failure. The CLI uses an ordinary connection and cannot use Tor.

```sh
node trusted-client.js read
node trusted-client.js post
node trusted-client.js report POST_ID
```

The post command reads a single line from standard input. Wait 15 seconds between requests. Keep test data synthetic.

## How to check the implementation

Run `npm test`. Supply `TEST_DATABASE_URL` for a disposable PostgreSQL database with schema creation privileges to include the PostgreSQL tests. Run `npm run check-mesh` separately. The automated demo posts to A, shuts A down, reads through B and verifies the original post. The tests also cover forwarding a signed removal, tampering, expiry, vote thresholds, rollback and partial expiry of a snapshot.

The v2 implementation uses [directory verification](directory.js), [signed snapshots](snapshots.js), [routing](mesh.js), [storage](storage.js) and [browser verification](proof.js). Peers pull each origin roughly every 15 seconds plus request time and can try two rotating mirrors. Each signed snapshot binds a network, origin, revision, issue time, count and Merkle root of ordered event signatures. Clients check a post's membership proof and publisher signature. A mirror can omit results. A dishonest publisher can sign conflicting views. Browser revision checks last only for the current session. A signed directory cannot guarantee honest operators or availability.

Each publisher has a pilot limit of 1,000 live records including removals. Full snapshot transfers and signature checks need load testing. Before live use, arrange independent operators, authenticated client distribution and key verification, an independent security review, a full Tor Browser test, backup retention controls, moderation coverage, directory renewal monitoring and outage drills. The [0.2 audit brief](AUDIT.md) documents the earlier design only.
