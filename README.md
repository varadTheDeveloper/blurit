# Blurit

Blurit is a free, text-only public board. You can read or post without an account, and your posts appear without a username or profile.

[Open Blurit](https://blurit.space/) · [Original board](https://blurit-4tp.pages.dev/) · [Host your own](relay/START.md)

**The new board is experimental.** One operator runs both the entry server and the publisher and may be able to link your connection to your posts. Use only public test messages without sensitive details. An independent security audit is pending. The two boards have separate feeds, and no posts were migrated from the original board.

## How Blurit compares

**[Explore all 36 alternatives, selection criteria and sources →](COMPARISON.md)**

| Feature | **Blurit** | [4chan](COMPARISON.md#public-boards-and-forums) (18+) | [Reddit](COMPARISON.md#public-boards-and-forums) | [Lemmy](COMPARISON.md#federated-communities) | [Nostr](COMPARISON.md#federated-and-relay-networks) | [SimpleX Chat](COMPARISON.md#private-messaging) | [PrivateBin](COMPARISON.md#links-pastes-and-secrets) |
|---|---|---|---|---|---|---|---|
| **Public posts** | ✅ Public feed | ✅ Threads | Varies by community | ✅ Public threads | ✅ Public notes | ❌ Private chats | ❌ Link sharing |
| **Post without a hosted login** | ✅ | ✅ | ❌ | ❌ | Signing keys | Local profile | ✅ On open servers |
| **Public author identifier** | ❌ | Optional name | ✅ Username | ✅ Server account | ✅ Public key | No global ID | No public profile |
| **Independent hosting** | ✅ Own board | ❌ | ❌ | ✅ Own server | ✅ Own relay | ✅ Own relay | ✅ Own server |
| **Shared network across independent servers** | ✅\* | ❌ | ❌ | ✅ Federation | ✅ Relay network | ✅ Messaging relays | ❌ Separate installations |
| **Automatic expiry** | ✅ 48 hours by default | As boards fill | Unverified | Default unverified | Optional, relay-dependent | ✅ Optional timers | ✅ Host-set timers |
| **Author deletion** | ✅\* Private receipt | ✅ Where allowed | ✅ | ✅ Can restore | Request only | Request within 24 hours | ✅ Deletion token |

\* **Experimental relay only.** The original Blurit runs as a standalone board and does not support author deletion. The experimental [relay 0.5.0](relay/START.md) supports federation when independent operators connect their servers and choose which ones to follow. To delete your own post, keep your private receipt. The server that first published it must be online to verify the receipt.

Posting without an account does not guarantee anonymity. Expiry and deletion may leave copies on other servers or devices.

The FAQ below covers the original Blurit.

## Who can see my post?

On the original Blurit, anyone who opens the feed can read your post. You can’t delete it yourself, and someone can save or share a copy. Leave out identifying details such as a school, phone number, or address.

## How long does my post stay up?

The [Worker settings](worker/wrangler.toml) set a 48-hour default and enable SQLite storage so posts survive restarts. Moderation or capacity limits can remove posts sooner. The [Worker](worker/src/index.js) checks hourly for expired posts and deletes them from the database. An open tab may still show them.

## What does Blurit keep?

Each post record contains a number, text, posting time, report count, and hidden status. It contains no IP address. The feed uses no cookies, ads, analytics, or third-party scripts.

The Worker temporarily keeps your IP address and last posting time in memory to enforce the default 15-second wait between posts. It clears old entries hourly. To prevent duplicate reports, it remembers your IP address and which posts you reported for roughly a day. Cloudflare may keep its own network logs.

## What if a post shares private information?

Click **Report** on the post. The maintainer can remove it, and the board automatically hides posts that reach the report threshold. [Community rules](https://blurit-4tp.pages.dev/about/rules.html)

Blurit is a non-commercial, open-source project. [FAQ](https://blurit-4tp.pages.dev/about/faq.html) · [Privacy page](https://blurit-4tp.pages.dev/about/privacy.html) · [Developer guide](worker/README.md) · [MIT license](LICENSE)
