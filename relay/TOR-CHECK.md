# Blurit 0.4.0 Tor smoke check

Run these checks from the relay directory with Node.js 26 and the project's existing dependencies installed. No additional npm packages are required.

Both modes generate fresh signing keys, an OHTTP gateway key, a gateway token and an administrator key. They use an in-memory SQLite database and synthetic text.

## Offline verification

```sh
bash tor-smoke.sh --local
```

Alternatively, run the Node program directly.

```sh
node tor-smoke.js --local
```

Offline mode requires neither Tor nor curl. It exercises the encrypted client, onion-only entry, private gateway and moderation storage over loopback without contacting the Tor network.

Expected output on success is

```text
PASS: offline loopback encrypted read, post, readback and report.
```

## Explicit live verification

Run this command only when live Tor verification has been explicitly requested.

```sh
bash tor-smoke.sh --live
```

Linux, a working Tor executable, curl with SOCKS5 hostname support and internet access are required.

To select a particular Tor executable, supply its path.

```sh
TOR_BIN=/usr/bin/tor bash tor-smoke.sh --live
```

Live mode starts a dedicated Tor process with temporary configuration and a fresh data directory. It publishes a short-lived v3 onion service whose only mapping points to the synthetic entry.

The entry and publisher bind to randomly assigned IPv4 loopback ports. The publisher has no onion mapping. Tor selects its own loopback SOCKS port.

The client uses its freshly pinned gateway configuration and the existing `client.js` implementation. The transport passes encrypted OHTTP request bytes to curl using SOCKS5 hostname resolution. Curl receives the temporary onion address through a private configuration file.

The test performs four operations.

1. Read the initially empty board.
2. Submit one synthetic post.
3. Read the post back and verify its contents.
4. Report the post and verify the moderation record in memory.

Only the initial read is retried while the onion service becomes reachable. Posts and reports are never automatically retried.

Expected output on success is

```text
PASS: live Tor onion encrypted read, post, readback and report.
```

## Timeouts and failures

Tor bootstrap has a 180-second limit. Initial onion availability has a 90-second retry window. Individual curl requests have a 22-second limit. The overall live check has a 360-second deadline.

A missing executable, failed bootstrap, unreachable onion, rejected exchange or incorrect database result produces a nonzero exit status. Live mode never falls back to offline mode.

Running either script without an explicit mode exits with status 2.

## Isolation and cleanup

The Bash wrapper creates a private directory under `/tmp`, clears inherited application and proxy settings, and installs cleanup traps. Node closes its HTTP listeners and database, stops its child processes and removes its temporary Tor state.

The scripts do not modify system Tor configuration, start system services, open firewall ports or use an existing board. They suppress Tor and curl diagnostics to avoid printing onion addresses, keys or listener ports.

Use an ordinary unprivileged Linux account. Avoid shell tracing or collecting temporary files as CI artifacts. A forced kill or machine crash can leave temporary files behind.

Live verification contacts the public Tor network and temporarily publishes an onion descriptor. Both operators share one machine and trust boundary. A successful check establishes functional connectivity and encrypted board operations. It does not establish operator independence, anonymity guarantees or production readiness.

A temporary onion service passed the live transport check under Ubuntu. This test used curl over SOCKS. It does not cover the Tor Browser UI.
