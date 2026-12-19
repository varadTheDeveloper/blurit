# Blurit 0.4.0 verification notes

Tests used synthetic content on one computer. This release has no public deployment or independent operator trial. The AI review in [REVIEW.md](REVIEW.md) is a starting point for an outside audit.

| Check | Observed result |
| --- | --- |
| Automated suite, Windows, Node.js 26.15.0 | 103 passed, 0 skipped with SQLite and an isolated PostgreSQL 18 instance |
| Automated suite, Ubuntu under WSL | 101 passed, 2 PostgreSQL tests skipped without the optional connection |
| Chrome | Independent static app loaded a directory from its preferred entry. The portable client made no entry request before consent. Published on one site, imported the demo profile, deleted from the portable client and checked another publisher. Repeated with open membership. |
| Interface | Checked the original repository page against the integrated board at 1,040 pixels and verified the new board at 370 pixels. The orange header, cream background and compact composer are preserved. Browser tests exercised the restored interface in signed mode. |
| Open federation | 16 Node publishers, 16 entries and 16 SQLite databases on loopback. All sites displayed one signed post and removed it after receipt deletion. After taking the first site offline, all 15 survivors displayed a new post. 50 OHTTP actions over about 108 seconds. |
| Large feed | Signed 16,000 synthetic messages, imported them into an in-memory mirror, verified 1,600 pages and all 16,000 proofs. Rejected rollback after a signed removal. |
| Concurrent reads | 128 of 128 encrypted loopback reads succeeded at concurrency 16. The sample p95 was 220 ms. This isolated benchmark disables batching and cooldowns and uses a fixed protocol clock. Public requests normally wait for five-second batches. |
| Tor | Temporary onion service on Ubuntu. A client using curl through Tor SOCKS performed encrypted read, post, readback and report. Test exited and removed temporary state. No Tor Browser UI or production onion site was tested. |
| Linux templates | Caddy 2.6.2 adapted and validated the proxy configuration with redundant header warnings. systemd-analyze verified the service template. These were offline syntax checks. |
| Discovery | Local tests cover injected DNS TXT responses, malformed results, timeouts, approved origin checks, signed refresh, CORS and rollback. No public DNS records were created. |

Run `npm test` after `npm ci`. Set `TEST_DATABASE_URL` only for a disposable PostgreSQL database. Use `node fleet.js 16` for the [process test](FLEET.md) and `node scale.js` for the [load test](SCALE.md). The raw [fleet](fleet-results.json) and [scale](scale-results.json) samples are included. The two benchmarks measure different workloads. The in-memory scale mirror is a test harness outside the 16 publisher identities.

The load test exposed a slow path for later pages. The source now uses an ordered SQLite index and verifies the cached proof head without rereading all signatures. One early local run took about 201 seconds for full pagination. The final sample took about 15 seconds. This comparison is directional and hardware-dependent.

The frontend ZIP for Pages was built locally. The board was tested on a separate HTTP loopback origin. No GitHub Pages site, DNS zone, TLS certificate or production VPS was modified. Physical independence, uptime under real internet conditions and anonymity against traffic analysis remain unverified.
