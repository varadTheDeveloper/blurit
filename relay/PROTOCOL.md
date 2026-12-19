# Blurit v1 Protocol

This covers legacy direct pulls. See [the v2 mesh guide](MESH.md) for signed directories, snapshot forwarding and proof verification.

Blurit is a direct pull protocol between configured peers. Each server hosts one signing origin and may display imported posts. Servers MUST NOT forward imported events. There is no SSE or push transport.

The keywords MUST, MUST NOT, SHOULD and MAY express normative requirements.

## Transport

Peers MUST use HTTPS with certificate verification. HTTP is permitted only for literal loopback addresses such as `127.0.0.1` and `[::1]`. Clients MUST NOT follow redirects.

Each configured peer MUST have a pinned origin. Clients MUST verify the origin of every response and event against that pin. Discovery alone MUST NOT establish trust.

## HTTP endpoints

### Origin discovery

```http
GET /relay/v1/info HTTP/1.1
Host: peer.example
Accept: application/json

```

A successful response contains exactly `v` and `origin`.

### Change retrieval

```http
GET /relay/v1/changes?after=0&limit=100 HTTP/1.1
Host: peer.example
Accept: application/json

```

A successful response contains exactly `v`, `origin` and `events`.

Both endpoints MUST return `200 OK` on success with these headers.

```http
Content-Type: application/json
Cache-Control: no-store
```

Invalid cursors or limits MUST produce `400 Bad Request`.

Query parameters are unsigned ASCII decimal integers without signs, whitespace or leading zeros except `0` itself. Duplicate and unknown parameters are invalid.

| Parameter | Minimum | Maximum | Default |
|---|---:|---:|---:|
| `after` | 0 | 9007199254740991 | 0 |
| `limit` | 1 | 100 | 100 |

## Wire grammar

Send UTF-8 JSON without a BOM and emit each member name once. The reference receiver uses ECMAScript JSON parsing (last value for repeated names) and validates the decoded values. Additional or missing fields are invalid. Object member order is insignificant. Types MUST match exactly without coercion. Keep decoded response bodies within 1 MiB.

The following grammar describes decoded JSON values.

```text
info    = { "v": 1, "origin": origin }
changes = { "v": 1, "origin": origin, "events": [event, ...] }
event   = {
  "v": 1,
  "origin": origin,
  "id": id,
  "seq": seq,
  "kind": kind,
  "created": created,
  "text": text,
  "sig": sig,
  "nonce": nonce
}

origin  = base64url(raw Ed25519 public key, 32 bytes)
id      = 64 lowercase hexadecimal characters
nonce   = 32 lowercase hexadecimal characters
seq     = integer in [1, 9007199254740991]
kind    = "post" | "remove"
created = integer in [0, 9007199254740991]
text    = JSON string
sig     = base64url(raw Ed25519 signature, 64 bytes)
```

`events` MAY be empty and MUST contain at most `limit` entries.

Base64url uses the RFC 4648 URL-safe alphabet without padding. Encodings MUST be canonical, including zero unused bits. `origin` has 43 characters and `sig` has 86.

`created` is the original Unix timestamp in milliseconds. TTL is exactly `172800000` milliseconds. An event is valid only when `created <= now` and `now - created < 172800000`.

## Text and Unicode

Post text MUST equal its ECMAScript `String.prototype.trim()` result and contain 1–500 UTF-16 code units. Supplementary Unicode characters count as two units.

Reject NUL, unpaired surrogates and text matching this ECMAScript regular expression.

```js
/(https?:\/\/|www\.)\S+/i
```

Removal text MUST be `""`. Implementations MUST NOT normalize Unicode, change line endings or replace malformed input.

## Identity and signatures

Generate a fresh cryptographically random 16-byte nonce for each post and encode it as lowercase hexadecimal.

Compute `id` as the lowercase hexadecimal SHA-256 digest of the UTF-8 encoding of this canonical array.

```js
JSON.stringify(["reblurit/id/1",origin,created,nonce])
```

Sign the UTF-8 encoding of the following canonical array using ordinary Ed25519 without prehashing.

```js
JSON.stringify(["reblurit/event/1",origin,id,nonce,seq,kind,created,text])
```

Canonical serialization MUST reproduce ECMAScript `JSON.stringify` exactly. Use compact arrays, decimal integers, escaped quotes and backslashes, standard short control escapes and lowercase `\u00xx` escapes for remaining controls. Leave `/`, U+2028, U+2029 and other valid non-control Unicode characters literal.

Verify both the recomputed ID and signature. Events MUST contain no client identity or IP address.

The [interoperability fixture](vector.json) supplies a fixed verification time in milliseconds and two example HTTP bodies. Use the fixture's clock for these historical examples. The [Python example](verify_vector.py) reproduces the IDs and checks both signatures with OpenSSL independently of Node. It only checks the fixture and does not implement network input validation.

## Publication and removal

Each origin MUST assign unique, strictly increasing positive safe revision numbers to every change, including removals.

Return only the latest local state per ID with `seq > after`, in strictly ascending sequence order. Return the earliest eligible revisions first. Expiry, local hiding and supersession permit gaps.

Only the authoring origin may remove a post. Removal preserves `origin`, `id`, `created` and `nonce`, receives a new sequence number and signature, and permanently wins over posts with that ID. Hidden posts MUST retain publishable removals until expiry.

## Synchronization and trust

New installations start each peer cursor at zero. Reject the entire page on any invalid, expired, future, wrong-origin, duplicate-ID or out-of-order event. Apply verified changes and persist the last returned sequence atomically. Empty pages leave the cursor unchanged.

Storage engines are invisible to peers because interoperability depends exclusively on observable wire behavior and durable revision semantics.

Rollback can strand cursors or reuse revisions. Restore monotonic sequence state before publishing. Key loss requires a new origin and explicit repinning.

Servers can censor or withhold events. Signed removals cannot guarantee deletion of copies already received.
