# Guide for security auditors

Blurit v5 is an accountless public text board. Every node holds a full copy. Posts travel through a small mix network and expire after 48 hours. It is about 2,000 lines of JavaScript with five direct dependencies. **No independent review has taken place.** The design, code, tests and this guide were written with heavy use of an AI assistant, so please treat our own claims as unproven.

## Start here

```sh
npm ci
node release.js verify     # you have the genuine release
npm test                   # unit, network, hostile-peer and fuzz tests
npm run simulate           # attack on the timing design
npm run stress             # 60 nodes, 30% hostile, about 5 minutes
node blurit.js --network my-audit --no-default-seeds
```

Read [THREATS.md](THREATS.md) for who should learn what. Suggested reading order: `core.js`, `cell.js`, `route.js`, `node.js`, `store.js`, `net.js`.

## Trust boundaries

| Boundary | Untrusted input | Code |
|---|---|---|
| Visitor or peer to node | Every HTTP request, cells, announcements | `handle`, `receive` in `node.js` |
| Peer to node | Logs, node lists, descriptors | `pull`, `discover`, `call` in `node.js` |
| Node to page | Everything. The page trusts its node only for availability | `web/app.js` |
| Any website to a home node | Cross-site requests, DNS rebinding | Host and Origin checks in `handle` |
| Download to computer | The release archive | `install.sh`, `install.ps1`, `release.js` |

## Claims worth attacking

1. **Unlinkability.** A record contains nothing that links two posts by one author or names the first node.
2. **Cover traffic.** What a visitor's network connection shows does not depend on whether they posted. See `createSender`.
3. **One honest stop is enough** to break a direct packet match between first and last stops. Only timing remains.
4. **Layered packets.** `cell.js` combines X-Wing, HKDF-SHA-256 and ChaCha20-Poly1305 in our own format, not HPKE or Sphinx. This is the part we most want checked. The clear depth byte and malleable padding are deliberate.
5. **Two implementations agree.** Nodes use OpenSSL and browsers use noble. A difference in signature or key handling would split the network.
6. **Convergence.** Nodes that have seen the same records show the same board, in any order of arrival. A withdrawal always wins.
7. **Only the one-time key can withdraw a post.**
8. **No internal requests.** A hostile peer cannot make a node contact private addresses, including by DNS changes.
9. **No visitor data on disk.** Addresses exist only in memory as keyed hashes.
10. **Reputation cannot be used to frame a node.** See `judge`. We suspect a well-placed attacker can still bias it.

## Questions we cannot answer ourselves

- Are a 15 second mean delay at each stop and a 10 second mean sending gap good choices for a small network? The simulation gives the same result as with 30 and 20 seconds, because only the ratio matters there. Real visitors come and go, which it does not model.
- Can a hostile first node learn more by giving each visitor a different node list or older descriptors?
- How much does polling the log every 10 seconds reveal?
- Does one Tor circuit per destination per hour harm home nodes more than we describe?
- How cheaply can one person place enough nodes to matter, and what would slow that without a central authority?
- Is Argon2id with 8 MiB and 6 bits a sensible cost for phones?

## Out of scope

The older versions in the Git history, denial of service by raw bandwidth, and compromised user devices.

## Reports

Use [SECURITY.md](SECURITY.md). We would like to publish the full report, including anything we have not fixed.
