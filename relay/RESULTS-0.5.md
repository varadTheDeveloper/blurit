# Blurit 0.5.0 · Local verification

These tests used synthetic posts on one Windows machine with Node.js 26.15.0. The source patch targets d100d20e97be5ecabc175f65c06ac6db7ea5d787 and adds relay/ alongside the original site. No production service or GitHub Pages configuration changed.

| Check | Observed outcome |
| --- | --- |
| Automated suite | SQLite and a disposable PostgreSQL 18 instance, including cross-database transfers. Use TEST_DATABASE_URL for the PostgreSQL cases. Only use a disposable database. |
| `npm run check-founder` | A introduced C to B. C stayed a candidate until B followed it. The test checked that the candidate was absent from B's browser bundle and that its snapshot was unavailable. After A's publisher and entry stopped, two fresh client profiles verified a new post from B and its deletion on both B and C. |
| `node fleet.js 16` | A separate test with preconfigured membership started 16 publishers, 16 entries and 16 SQLite databases. All sites saw a post and its deletion. After one site stopped, the remaining 15 verified a second post. |
| `npm run check-sync` | With 500 posts, one run transferred 186,977 payload bytes initially, 248 when unchanged, 597 for an addition, 580 for a removal and 248 for partial expiry. A deliberately corrupted update triggered a verified full transfer. Counts exclude HTTP headers and TLS. |
| `npm run scale` | In-memory simulation verified 16,000 proofs. All 128 encrypted reads succeeded at concurrency 16. The simulated deletion succeeded and rollback was rejected. |
| Chrome | A managed board created a post and issued a receipt. A fresh portable client using B's profile verified the post without receiving or visiting A's non-advertised route. The read-only dashboard rendered locally. |
| Proxy | Caddy accepted the example configuration in Ubuntu under WSL with redundant header warnings. No real domains or certificates were used. |

**Limits.** The 16-site test uses known addresses. The automatic introduction test uses three sites. Neither shows performance across real independent operators or a hostile public network. No new live Tor check or external security audit was performed for 0.5.0. A single VPS administrator can observe both roles. Use synthetic posts during evaluation. See [operating limits](PEERS.md) and [the audit plan](AUDIT.md).
