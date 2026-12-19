# Blurit 0.4.0 local scale benchmark

Run from the relay directory with Node.js 26 and the project's normal dependencies installed.

```sh
node scale.js
```

The default run creates 16 synthetic publishers, signs 1,000 posts per publisher, and imports all 16,000 posts into one additional SQLite mirror. It verifies the complete paginated feed, runs concurrent encrypted reads, and checks a signed removal.

The command writes one JSON document to stdout. Exit code 0 indicates that all checks and encrypted reads succeeded. Exit code 1 indicates a failed check, configuration error, or unsuccessful read.

## Configuration

| Flag | Environment variable | Default | Range |
| --- | --- | ---: | ---: |
| `--origins` | `SCALE_ORIGINS` | 16 | 1–16 |
| `--events` | `SCALE_EVENTS` | 1000 | 1–1000 |
| `--reads` | `SCALE_READS` | 128 | 1–128 |
| `--concurrency` | `SCALE_CONCURRENCY` | 16 | 1–16 |

Flags take precedence over environment variables. Events are counted per publisher. Effective concurrency cannot exceed the requested read count.

Run a small correctness check with

```sh
node scale.js --origins 2 --events 20 --reads 8 --concurrency 2
```

Capture a full run with

```sh
node scale.js > scale-results.json
```

PowerShell also supports environment configuration.

```powershell
$env:SCALE_ORIGINS = '4'
$env:SCALE_EVENTS = '100'
$env:SCALE_READS = '32'
$env:SCALE_CONCURRENCY = '4'
node scale.js
```

Clear those variables before returning to the default workload.

## Workload

1. Generate independent signing identities for the publishers and target mirror. Open a separate in-memory SQLite database for each identity.
2. Publish synthetic text through `store.publish`, including real event signing, verification, revision updates, and database transactions.
3. Generate each publisher's signed snapshot through `meshRoutes`.
4. Import every snapshot into the target through `mergeSnapshot`, including signature verification, event persistence, and proof storage.
5. Read every ten-post feed page. Verify each event signature, Merkle path, snapshot signature, expected identity, content, ordering, and pagination boundary. Check the empty terminal page.
6. Start an ephemeral OHTTP gateway and entry on IPv4 loopback. Perform one encrypted warm-up read, then distribute concurrent encrypted reads across the populated feed. Verify every returned proof and compare the results with the expected page.
7. Remove the first visible post at its publisher, import the replacement snapshot, reject the previous snapshot, and verify the stored removal and complete remaining feed.

The mirror has its own identity and imports every publisher's snapshot. It contributes no posts.

Protocol time stays fixed during publication, import, pagination, and encrypted reads. It advances by one second for removal. This keeps snapshot freshness independent of machine speed. Elapsed measurements use the monotonic performance clock.

## Local isolation

All databases use SQLite `:memory:`. The benchmark generates fresh signing keys, gateway keys, and bearer credentials for each run.

Both HTTP servers bind exclusively to `127.0.0.1` on operating-system-assigned ports. An additional temporary loopback receiver measures the installed OHTTP encoder's request size before the entry starts. Its intentionally rejected calibration request is excluded from read metrics.

The encrypted workload uses the existing `exchange`, `createEntry`, and `gatewayRoute` implementations. The gateway decrypts requests locally and serves the mirror's mesh feed. The reserved `.invalid` inner target remains inside OHTTP.

The benchmark supplies its own synthetic directory and never calls peer discovery, remote snapshot fetching, or production configuration loaders. It rejects explicitly enabled Node environment proxy support.

Cooldown and batch delay are disabled only on the temporary benchmark entry. Production entry configuration, authentication, replay protection, request padding, encryption, and proof verification remain unchanged.

Servers and databases are closed during cleanup. No persistent benchmark database or signing key is created.

## Interpreting results

| JSON field | Meaning |
| --- | --- |
| `ok` | All correctness checks and measured reads succeeded |
| `runtime` | Node version, platform, architecture, and available parallelism |
| `config` | Effective workload parameters |
| `setupMs` | Identity generation and database initialization |
| `publish` | Signed event publication count, elapsed milliseconds, and events per second |
| `snapshots` | Snapshot generation count, elapsed milliseconds, and snapshots per second |
| `import` | Imported event count, elapsed milliseconds, and events per second |
| `pagination` | Complete feed traversal, page count, verified proofs, and proofs per second |
| `ohttp.successful` | Successfully decrypted and verified reads |
| `ohttp.failed` | Failed encrypted reads |
| `ohttp.successPercent` | Percentage of measured reads that succeeded |
| `ohttp.successfulPerSecond` | Successful reads divided by measured workload duration |
| `ohttp.p50Ms` | Median successful read latency |
| `ohttp.p95Ms` | Nearest-rank 95th percentile successful read latency |
| `ohttp.maxMs` | Maximum successful read latency |
| `ohttp.requestBytes` | Measured encrypted request body size |
| `ohttp.warmupMs` | Initial verified encrypted read duration |
| `ohttp.errors` | Failure counts grouped by error category |
| `removal` | Removal propagation time, remaining feed count, and rollback rejection |
| `memoryBytes` | Process memory samples and peak resident memory in bytes |
| `totalMs` | Complete benchmark duration including setup and cleanup |

Encrypted read latency includes client encryption, loopback forwarding, gateway processing, SQLite access, proof construction, response decryption, and client proof verification. Warm-up and request-size calibration are excluded from timed read statistics. Percentiles are `null` when no measured reads succeed.

Memory samples include the benchmark's expected-event collection, cryptographic allocations, SQLite databases, and all HTTP components in the same process. Peak RSS comes from the operating system's process resource accounting. Garbage collection timing can affect individual samples.

## Reproducibility and scope

Use the same Node release, dependency versions, workload parameters, and machine for comparisons. Run several independent processes and compare median throughput, p95 latency, and peak RSS. Synthetic keys and nonces are freshly generated, so event identifiers and individual timings vary.

The default workload exercises the configured publisher and snapshot limits. Full proof traversal can take substantial time because the existing mesh implementation constructs Merkle paths for every returned event.

These measurements describe a single-process, in-memory SQLite workload with encrypted loopback transport. They exclude disk durability, PostgreSQL, public network latency, Tor, production admission delays, remote federation transport, and directory distribution. Production capacity requires separate measurements under deployment conditions.

No hardware-specific performance figures are assumed. Each execution reports its own measured results.
