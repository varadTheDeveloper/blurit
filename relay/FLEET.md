# Blurit 0.4.0 local fleet test

Run from the relay project with Node.js 26 and the project's existing dependencies installed.

```sh
node fleet.js
node fleet.js 3
node fleet.js 16
```

The default is 16 publisher nodes. The optional argument accepts an integer from 3 through 16. Invalid arguments exit with status 2.

## Scope

Each node runs an independent `server.js` process and a paired `entry-server.js` process. A 16-node run starts 32 child processes alongside the test coordinator.

Every publisher receives its own SQLite database, signing key, OHTTP gateway key, administrator credential and entry token. The coordinator generates a unique network name and a self-signed version 3 card for each node. `openFromCards` verifies the cards and constructs the shared open directory and follow list.

All nodes participate in open mode without a voter or threshold-signing authority.

The harness reserves ephemeral IPv4 loopback ports during setup and releases each reservation immediately before launching its corresponding process. There is a small bind race between release and startup. A startup failure fails the test.

All configured publisher and entry addresses use `127.0.0.1`. The OHTTP client's `board.invalid` target is encoded inside the encrypted request and handled by the local gateway. No external service, browser or public directory is required.

## Checks

1. Wait for every publisher directory endpoint and entry root to respond successfully. Check that every configured SQLite database file exists and is nonempty.
2. Publish a unique text post through the first entry using the real OHTTP client. Generate a random 64-character lowercase hexadecimal secret and submit the SHA-256 digest of its ASCII representation.
3. Read through every entry after federation has had time to run. Verify the post ID, origin and text through the network client's signed-proof validation.
4. Construct an author receipt from the publication acknowledgement and retained secret. Submit deletion through `deletePost`, checking that the consent callback identifies the original publisher, entry and post.
5. Read every board again and require the deleted post to be absent everywhere.
6. Stop the first publisher and its paired entry. Wait for both processes to exit.
7. Publish a different post through the second entry while the first pair remains offline.
8. Verify the second post on all surviving nodes and confirm the first post remains absent.

Each client is pinned to its assigned entry and automatic switching is disabled. This prevents another healthy entry from silently satisfying a failed node's read. The test disables the client's optional initial-read prerequisite so the first operation can be a publication.

The offline check demonstrates availability through another publisher. It does not exercise automatic client switching, recovery after restart or rejoining an offline node.

## Timing

The test uses real clocks, HTTP requests, OHTTP encryption and the server's normal federation scheduler.

Board requests to the same entry are separated by at least 15.25 seconds after completion of its preceding request. Different entries are exercised concurrently. Startup readiness probes use ordinary HTTP endpoints.

After each publication or deletion the harness waits 17 seconds before checking replication. The supplied server schedules each peer's next synchronization 15 seconds after the preceding synchronization finishes. A slow or unsuccessful synchronization can therefore cause a test failure.

The nominal scheduled waits total approximately 81.5 seconds. Startup, request processing and shutdown add overhead. The target is approximately 90 seconds on a sufficiently provisioned machine. The coordinator enforces a 180-second test deadline and allows up to another 10 seconds for shutdown before emergency termination. Filesystem cleanup retries can add time.

The test intentionally performs a single verification round per phase. It does not repeatedly poll a rate-limited board endpoint.

## Results

Standard output contains one JSON metrics record for a completed run. Child standard output is suppressed. Unexpected child exits include a bounded diagnostic from standard error.

| Field | Meaning |
| --- | --- |
| `ok` | All checks and normal cleanup succeeded |
| `nodes` | Configured publisher count |
| `entries` | Configured entry count |
| `sqliteDatabases` | Nonempty database files observed at startup |
| `published` | Confirmed publications |
| `replicated` | Nodes that verified the first post, including its publisher |
| `deleted` | Nodes that verified deletion |
| `offline` | Publisher and entry pairs deliberately stopped |
| `survivingReplicas` | Surviving nodes that verified the second post |
| `ohttpRequests` | Board operations attempted |
| `timingsMs` | Cumulative elapsed milliseconds from coordinator startup |
| `failedPhase` | Phase active when the first failure occurred |
| `error` | First failure message, when applicable |

For a successful run with N nodes, expect two publications, N initial replicas, N deletion confirmations, one offline pair, N − 1 surviving replicas and 3N + 2 OHTTP operations.

Exit status 0 indicates success. Exit status 1 indicates a failed check, timeout, interruption or cleanup failure.

Timing values measure when the coordinator completed each check. They do not measure the exact instant a remote database received an update.

## Isolation and cleanup

The coordinator creates a fresh directory under the operating system's temporary directory. All generated keys, configuration files, working directories and SQLite files reside there.

Children receive a restricted environment with explicit test configuration. Existing relay configuration, credentials and database environment variables are excluded.

Normal completion, failures, SIGINT, SIGTERM and SIGHUP trigger child shutdown and temporary-directory removal. Children that fail to exit promptly receive SIGKILL. Forced termination of the coordinator by the operating system, power loss or persistent filesystem errors can prevent cleanup.

The harness is a functional local federation test. It does not establish production throughput, internet-scale reliability or anonymity guarantees.
