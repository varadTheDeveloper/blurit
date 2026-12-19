# Implementing a storage adapter

These are the v1 adapter requirements. In [v2 mesh mode](MESH.md), also implement the directory version checks, snapshot merging and proof retention in [storage.js](storage.js).

An operator picks one adapter per relay. The reference [store](storage.js) uses SQLite or PostgreSQL. A different implementation can use any engine that provides atomic writes, durable ordering and uniqueness. Physical table names and SQL types are private to the adapter.

The [HTTP application](app.js) takes a store object. The [pull client](protocol.js) only needs its cursor and apply methods. For a third engine, supply the same methods from a new module, point the store import in [server.js](server.js) to it, and connect its local configuration. Leave the wire format unchanged. An independent implementation in another language only needs the [protocol](PROTOCOL.md).

## Durable invariants

1. Bind the database to the local origin on first open. Reject a different key on restart. Keep the high-water revision even after every post expires.
2. Keep the latest signed event for each ID, plus a separate local hidden flag. Enforce uniqueness of both ID and the pair of origin and sequence. Never advance a local sequence for an imported event.
3. Allocate the next revision, sign and save in a single serialized transaction. Clients must never observe a higher committed revision while a lower one can still commit later.
4. Maintain one independent cursor per remote origin. Persist changes and their cursor in one transaction. A rollback must leave both unchanged. Compare the old cursor inside that transaction to detect racing pulls.
5. A signed removal replaces stored public text with an empty string. Keep that record through the post's original lifetime. Removing an already absent ID from a previously unseen peer must still create the removal record. Never accept a subsequent post for a removed ID.
6. Keep local report data and hidden flags private. Do not export imported events. Exclude expired records from results regardless of cleanup frequency.

## Node interface

Methods return promises. All clock values are Unix milliseconds. The signer callbacks are synchronous. Examples are in [relay.test.js](relay.test.js).

| Method | Contract |
| --- | --- |
| `publish(build)` | Allocate a revision and save the verified local post from `build(seq)`. Return that event. |
| `remove(id,build,now)` | Replace a live local post with the verified removal from `build(seq,old)`. Return the event or null if ineligible. |
| `changes(after,limit,now)` | Return eligible local events in increasing revision order. Include removals for hidden posts. |
| `cursor(origin)` | Return the peer's last applied revision or zero. |
| `apply(origin,after,events,now)` | Apply the verified page atomically. Return false on a stale cursor and true on success. Reject invalid changes. |
| `feed(now,limit,offset)` | Return visible posts from the local origin and configured peers, newest first, then by ascending ID. |
| `get(id)` | Return the internal event or null. Callers check expiry and kind. |
| `hide(id,now)` | Persist a local hide and return whether a live post changed. |
| `sweep(now)` | Delete events whose original lifetime ended. Preserve counters and cursors. |
| `close()` | Release database resources. |

When moving between databases, preserve the signing key, origin, high-water revision, per-peer cursors, hidden flags and all unexpired events including removals. Pause writes and verify the result before restarting. If authoritative revision or removal history is missing, keep the restored feed offline. There is no migration tool in this release.
