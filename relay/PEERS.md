# Blurit 0.5.0 · Connect independent sites

This page covers managed one-way follows. For automatic two-way sharing use the [guided installer](../INSTALL.md) and select **Join Blurit** or **Custom publisher**.

**A is the first site.** It can publish and read its own posts without anyone else. B can start just as independently. B needs one introduction to learn where A lives. No master server registers either site.

**B follows A.** B checks A’s signature and asks A for updates. If A introduces C, B records C as a candidate. Nobody on B visits C automatically. Following is one-way, so A must choose to follow B for B’s posts to appear there. Operators can have different feeds.

**A disappears.** If B and C already follow one another, they can keep exchanging new posts. Readers need a working frontend and a route to B or C. Someone who knows only A needs a fresh invitation or profile. Posts signed by A become unavailable once the last proof is two minutes old.

## Try it on one computer

From the extracted folder with Node.js 26, run `npm ci` once. Open two terminals there. Start A in the first.

```sh
node blurit.js init A blurit http://127.0.0.1:8787 http://127.0.0.1:8790 --share
node blurit.js run A
```

In the second terminal, create B. Import one or more local invitation files. This stage works offline.

```sh
node blurit.js init B blurit http://127.0.0.1:8788 http://127.0.0.1:8791 --share
node blurit.js import B A/invitation.json
node blurit.js list A
node blurit.js list B
```

Compare the SHA256 fingerprint under B’s candidate with A’s own listing. On a real network use an independent channel. Replace ORIGIN_A below with A’s full 43-character Origin value, not its URL or fingerprint. A follow checks that the publisher actually serves that signed invitation.

```sh
node blurit.js follow B ORIGIN_A
node blurit.js run B
```

Visit [A](http://127.0.0.1:8790/) and [B](http://127.0.0.1:8791/). Publish synthetic text on A, wait about 20 seconds, then refresh B. For two-way exchange use a third terminal to import B into A and follow B. A running supervisor reloads both local services after a route change. Brief interruptions are possible. Reload the board after a change. Avoid repeating an unconfirmed write.

## Manage B

| Command after `node blurit.js` | Effect |
| --- | --- |
| `dashboard B` | Prints a private, random loopback URL for a read-only dashboard. Never expose it through a proxy. |
| `list B` | Prints verified invitations, origins, expiry and last check. |
| `poll B` | Requests identities and introductions only from currently followed publishers. Running sites do this about once per minute. |
| `follow B KEY` | Confirms the exact identity and enables sync. A changed invitation needs review again. |
| `unfollow B KEY` | Returns the site to the candidates list. |
| `ignore B KEY` or `mute B KEY` | Sets the corresponding label. Both stop synchronization and exclude this source from the local feed. |
| `block B KEY` | Stops following. A later invitation cannot override a block. |
| `unblock B KEY` | Returns the key to candidate status. Following requires a separate decision. |
| `profile B B-public.json` | Writes a new browser profile. Use a new filename for each export. |
| `renew B --share` | Issues a higher revision valid for 30 days. Omit the flag to turn off introductions. |
| `rotate B --share` | Creates B-rotated with a new database and keys, signed by the previous key. Stop B before running B-rotated. Use a fresh PostgreSQL database if applicable. |
| `revoke B` | Permanently revokes this identity locally and stops the running site. Deliver its signed invitation.json to peers independently so they can import the revocation. |

The online supervisor renews active invitations during their last seven days, preserving the sharing choice. An expired site needs manual renewal. Import fresh invitations from contacts after extended downtime. Rotation requires review, a trusted prior identity and the signed transition. New contacts may need the old still-valid invitation first or a new ordinary renewal. After a suspected compromise verify the replacement independently. Never rely solely on a signature from a lost key. Rotation does not migrate posts or private deletion receipts.

Keep the private site directory out of repositories, web roots and shared folders. Only invitation.json and deliberately exported browser profiles are for distribution. If a crash leaves run.lock or peers.lock, verify that the corresponding processes have exited before clearing that specific stale lock. Concurrent operator changes can invalidate a poll. Retry after the active command finishes.

## Browsers and sharing

Open the entry directly or use the portable or Pages client with the exported browser profile. Verify its source independently. A valid self-signature proves key control only. The profile controls which keys your browser trusts. Profiles contain the issuing site, other explicitly shareable routes and verification fingerprints for non-advertising peers. A fingerprint can be matched to a known key. A post exposes its publisher key. This design cannot hide all relationships. The publisher identity endpoint is public for anyone who knows its address.

No browser crawls the introduction list. Automatic switching starts disabled for managed profiles. A user's opt-in permits alternate reads among eligible routes. Writes are never silently retried. Browser profiles are fixed at export and expire at the earliest included invitation expiry. Reissue after key, route or membership changes and before expiry. Previously distributed static profiles cannot be recalled remotely. A user with a receipt needs a current route to the original publisher to delete. Use its entry directly if it is missing from a profile.

## When a VPS is available

Use the same commands with two separate HTTPS hostnames you own, publisher first, entry second. Use bare lowercase origins without ports or paths. Local loopback invitations cannot join a public site. Keep the same network name across operators. Use independent starting invitations from different operators when available. DNS bootstrap belongs to [signed mode](DNS.md). Open mode starts with local files and exchanges invitations over HTTPS.

The combined runner binds the publisher to 127.0.0.1 port 8787 and the entry to port 8790 unless PORT and ENTRY_PORT override them. The entry uses a private loopback gateway. Behind Caddy set LOCAL_PROXY=1 and set FRONTEND_ORIGINS to the comma-separated exact frontend origins you control. Include http://127.0.0.1:18888 only to support the portable client. Adapt [the Caddy template](deploy/Caddyfile) for the two names. Remove the publisher’s @gateway matcher and handle block for this combined arrangement. Keep the gateway, management and database ports off the public Internet. Use a host firewall to deny internal, metadata and other special destinations for outbound peer traffic. Public peer requests require HTTPS on port 443 with public IPv4 resolution. They reject redirects, pin the resolved address and limit response bytes and time.

Each site defaults to its own SQLite file. Set DATABASE_URL to choose a separate PostgreSQL database for that site. Both use the same HTTP wire format. Back up keys securely and consider retention implications before backing up posts. The combined pilot gives one administrator both halves of the privacy boundary. For distinct trust domains see [separate service deployment](deploy/DEPLOY.md), which uses manual open lists or signed membership. Never copy an entire managed site to a separate entry.

## Protocol limits

GET /relay/v4/identity returns the signed v4 invitation. GET /relay/v4/introductions returns at most 16 active opted-in invitations. Publisher checks use at most three concurrent requests per process. A book holds up to 256 peer rows, including retained blocks, with at most 24 pending candidates per source and 15 remote follows plus self. Keep this limit until larger deployments have been measured.

A publisher polls each selected origin roughly every 15 seconds. After the first full signed snapshot it requests /relay/v4/delta/ORIGIN/REVISION. It reconstructs the current set, drops expired items, applies signed removals and verifies the complete new signed snapshot before merging. Missing history or invalid changes trigger a full snapshot attempt. A failed source may be retried through followed mirrors. Neither a mirror nor a discovered site can make itself trusted. No global erasure, universal uptime or anonymity guarantee follows from this design.
