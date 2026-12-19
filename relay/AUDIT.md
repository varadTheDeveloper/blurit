# Blurit 0.2.0 · privacy review and external audit brief

Historical scope only. The [0.4.0 mesh](MESH.md) adds new trust and routing assumptions that require their own review.

**Release decision — local evaluation only.** The team performed implementation tests and a second Codex session reviewed the design. Neither constitutes an independent audit. No outside party received the code, keys or data.

## Security objective

For an honest client running verified code, only the entry should observe the immediate browser connection. The publisher should see the decrypted action and the entry connection. Both can read the public board. This separation assumes no operator collusion, no compromise of client code or secret keys and no observer able to reliably correlate both sides. It is not a promise of anonymity.

## Design under review

- The [browser client](client.js) uses the standard encoding from @hpke/ohttp with P-256, HKDF-SHA256 and AES-128-GCM. [RFC 9458](https://www.rfc-editor.org/rfc/rfc9458.html) describes the roles and privacy assumptions. The internal board.invalid URL is an encoded request target only. The gateway dispatches a fixed operation list locally.
- The [entry](entry.js) accepts 4,224-byte encrypted requests. It creates a new request to a fixed gateway URL, drops client headers, shuffles each five-second batch and waits for all its results before releasing responses. Successful inner responses use 32,768 bytes of padded JSON before encryption. Transport failures can look different.
- The [publisher](gateway.js) checks an entry bearer token, decrypts the request, validates the target and accepts three actions. Requests contain a minute bucket. It accepts two preceding minutes through one future minute. A short-lived digest of the encrypted request is claimed in the database before any side effect. A crash can consume a request without completing its operation. A freshly encrypted manual retry is a different request.
- Public creation times round down to the minute. Feed visibility ends no later than 48 hours from publication. Cleanup runs on startup and every minute. Deleted rows do not imply physical erasure. Report flags persist without reporter IDs, and repeated flags collapse into one.
- [Public federation](PROTOCOL.md) uses separate Ed25519 signing keys and independent databases. Sequence numbers reveal order. A disconnected peer can keep displaying a removed post until it synchronizes or the post expires.

## Internal findings and follow-up

| Priority | Finding | Response and remaining exposure |
| --- | --- | --- |
| High | The entry serves the web client and embeds its key | Added a local client with an independently supplied key. A web visitor must still trust the delivered page. Establish signed release distribution and a trusted public-key channel. |
| High | Loopback address sharing starves Tor users under per-IP throttling | Added bounded global admission for an onion-only process. Concurrent local requests passed. Validate fairness and capacity over Tor. |
| High | The publisher can match timing with a cooperating entry or other observer | Fixed-size messages and short batches limit some signals. A batch containing one post provides little protection. Study realistic traffic and review timing leaks before launch. |
| High | Plaintext survives in copies, journals, backups and remote replicas | Tested application expiry and removal. Require documented retention limits, cleanup alerts and a recovery drill with every operator. |
| Medium | Transport timeouts can leave publication status uncertain | No automatic retry. The UI suggests checking the feed before submitting again. Test failure handling with real proxies. |
| Medium | Gateway key disclosure or a malicious entry can undermine the model | Require separate hosting, key rotation, revocation and incident response. No forward secrecy guarantee for captured submissions after gateway key compromise. |

## Evidence and scope

Ten automated tests passed locally with Node 26, including an isolated PostgreSQL 18 integration database and SQLite. Tests cover encrypted actions through loopback HTTP, equal message sizes, rejection of modified or stale requests, replay protection, browser-header separation, flag handling, wrong client pins, onion-mode admission, cross-database replication, restart state and expiry. The browser demonstration published and read a synthetic post. Tor accepted the configuration offline. The npm advisory check reported no known dependency vulnerabilities at the time of testing. No independent OHTTP interoperability or live Tor testing was performed.

## Commissioning an independent review

Give the reviewer the source ZIP and its SHA-256 checksum, a synthetic staging environment, the deployment diagram, actual reverse-proxy and retention policies, and the expected key distribution process. Exclude production keys, database exports and visitor logs. Ask a reviewer outside the implementation team to reproduce the build and evaluate the following.

1. Verify the OHTTP profile against an independent implementation and assess library versions, key management and browser delivery integrity.
2. Trace synthetic actions at every boundary. Evaluate metadata exposure, response classes, linkability under low activity, clock differences and collusion assumptions.
3. Review admin isolation, report abuse, offline peer removals, access to expired records, disaster recovery and failure handling across both storage engines.
4. Observe a controlled onion deployment using [the acceptance checklist](TOR.md). Verify operational logging, network separation and resource limits.
5. Return a scope statement, reproduction evidence, severity-ranked findings, residual risks and an independent retest of corrected findings. Record the exact reviewed build hash. Do not claim an audit result until that report exists.
