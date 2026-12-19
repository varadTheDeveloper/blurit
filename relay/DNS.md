# Blurit 0.4.0 DNS TXT bootstrap

DNS TXT discovery is optional and available in the Node operator CLI and the supervisor that calls it. Browser clients only use entry HTTPS endpoints.

## Manual bootstrap

Existing `seeds.json` files continue to work without TXT queries.

```json
["https://publisher.example", "https://backup.example"]
```

Run discovery with independently obtained trust pins.

```sh
node operators.js discover trust.json seeds.json cached.json
```

The first successful discovery creates a signed directory cache. Alternatively, place an independently obtained signed directory at `cached.json` before discovery.

## Enable DNS TXT discovery

Explicitly list the DNS names you consent to query in `seeds.json`.

```json
{
  "urls": ["https://publisher.example"],
  "dns": ["seed1.example", "seed2.example"]
}
```

Publish one TXT record per publisher origin.

```dns
seed1.example. 300 IN TXT "blurit-v2=https://publisher.example"
seed1.example. 300 IN TXT "blurit-v2=https://backup.example"
seed2.example. 300 IN TXT "blurit-v2=https://backup.example"
```

Use canonical HTTPS origins without paths or trailing slashes. The CLI joins TXT chunks belonging to the same record.

With an existing signed cache, DNS-only discovery is also supported.

```json
{
  "urls": [],
  "dns": ["seed1.example"]
}
```

Set `dns` to `[]` and supply manual URLs to disable TXT discovery.

## Trust and limitations

- Without a cache, discovery requires manual URLs and skips TXT queries.
- Before TXT lookup, the CLI verifies the cached directory against the pinned trust configuration at its issuance time. Future-issued, tampered and insufficiently signed directories are rejected.
- An expired signed directory can authorize publisher addresses. It cannot become the active directory again after expiration.
- TXT records can select only exact HTTPS `node.url` values from the verified cache. Entry addresses, IP literals and unknown publishers are ignored.
- New publishers require an updated signed directory or an explicitly configured manual URL.
- Manual URLs take priority. Discovery accepts up to 16 distinct publisher addresses and eight distinct DNS names. Queries run concurrently with a two-second timeout each. Each answer is limited to its first 32 records.
- Resolver failures leave manual addresses available. If no publisher responds, an existing valid directory may still be retained.
- TXT queries expose configured seed names to DNS infrastructure. DNS responses can be suppressed or manipulated. Directory signatures remain mandatory. Ordinary hostname resolution for HTTPS connections still applies when TXT discovery is disabled.

## Tests

```sh
node --test dns-seeds.test.js operators.test.js
```

The DNS tests use injected resolvers and simulated HTTP responses. They require no public DNS service.
