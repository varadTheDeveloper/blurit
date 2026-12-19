# Blurit 0.4.0 — Internal security review and independent audit handoff

**Status: Independent audit pending. Public release not recommended yet.**

This is a second AI design review of supplied source excerpts. It is neither independent assurance nor a professional security audit. No code was executed for this review. Storage, receipt generation, proof verification, snapshot validation, dependencies, deployment configuration and infrastructure were unavailable for full inspection.

Reported testing demonstrated a working ephemeral onion service and 16 locally paired nodes. No independent operators participated. These results establish limited functional evidence. They do not establish anonymity, operational decentralization or resistance to coordinated observation.

## Findings and local verification objectives

### P0 — Privacy and role separation

`entry.js`, `gateway.js`, `network-client.js`

The entry observes connection metadata and encrypted requests. The gateway receives plaintext actions. Shared administration, infrastructure or logs can reconnect these observations. Small batches provide little timing protection, especially during quiet periods. Entry-served JavaScript also controls what users submit.

Require independently administered roles, separate credentials and infrastructure, minimal metadata retention, reproducible frontend builds and documented trust assumptions.

**Verify** using isolated entry and gateway fixtures, synthetic messages and controlled clocks. Inspect headers, logs, error reports and retained records. Confirm that client addresses never reach gateway requests and plaintext never appears in entry logs. Compare single-request and concurrent batches. Document remaining timing exposure.

### P0 — Author deletion and retention

`ui.js`, `network-client.js`, `gateway.js`, `mesh.js`

Deletion depends on possession of a receipt and availability of the original publisher. A lost publication acknowledgement can leave an accepted post without a usable receipt. Clipboard copies may persist. Publisher acknowledgement cannot guarantee removal from mirrors, backups or independent archives.

Document these limits. Review receipt recovery, storage retention and removal propagation.

**Verify** with two local publishers and a mirror. Publish synthetic text, cancel deletion, submit an unrelated receipt, then delete with the correct receipt. Confirm cancellation sends nothing, unrelated posts remain unchanged and deletion survives restart and synchronization. Simulate a lost acknowledgement and an offline mirror. Measure how long old copies remain visible after reconnection and expiry.

### P1 — Static discovery and rollback

`browser-discovery.js`, `directory.js`, `network-client.js`, `ui.js`

Static discovery depends on bundled trust and approved entries. Clearing browser storage can discard newer directory history. Cross-tab updates may race where browser locking is unavailable. A client given an unavailable preferred entry now refuses to connect. CLI clients without a preferred entry can select one at random.

Require explicit destination approval and consistent rollback protection. Document recovery when approved entries disappear.

**Verify** with signed fixture directories, a fake clock and a recording fetcher. Exercise expiry, conflicting versions, unavailable storage, concurrent tabs and removed preferred entries. Confirm no silent destination changes, no acceptance below retained version floors and zero static discovery requests in onion mode.

### P1 — DNS privacy and destination policy

`dns-seeds.js`, `directory.js`, `open-network.js`, `mesh.js`

DNS queries disclose discovery interests to resolvers. DNS selection can use a directory verified at its issuance time even after expiry. HTTPS origin validation alone does not establish whether an address resolves to an appropriate public destination.

Keep DNS optional. Separate historical bootstrap permission from current authorization. Enforce deployment-specific outbound destination restrictions.

**Verify** with an injected resolver and simulated network responses. Check timeout, malformed TXT records, duplicates, expired directories and manual fallback. Confirm DNS cannot introduce unapproved origins. Verify onion deployments make no discovery DNS queries.

### P1 — Open follow lists

`open-network.js`, `ui.js`, `mesh.js`

Open cards establish control of signing keys. They do not establish operator independence. Cards lack practical expiry or increasing versions. Old endpoint configurations may remain acceptable after rotation. Importing cards creates trust directly from the supplied list.

Require explicit follow-list approval, authenticated updates, documented removal and key rotation procedures.

**Verify** using locally generated cards. Check exact membership, duplicate rejection, removal, endpoint rotation and reimport of older cards. Confirm removed operators receive no subsequent synchronization requests after configuration replacement.

## Outside review

An independent reviewer should receive the exact release, dependency lockfile, deployment configuration with secrets removed and the local test fixtures. Ask for written findings, evidence, residual risks and retests of any fixes. Keep testing isolated from real users. No outside review has been conducted.
