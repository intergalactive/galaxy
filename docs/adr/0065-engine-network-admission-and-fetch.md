# ADR-0065: Engine network admission and shared fetch

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

Runtime features need one egress policy even when several engines share a
process. Checking an HTTP request only at its call site leaves automatic
redirects, reconnects, and alternate transports outside that policy.

## Decision

- Core owns one admission gate and fetch stack per engine. Adapters check the
  URL before proxy selection or DNS, and the HTTP dial adapter checks it again
  for each new connection. Offline requests go direct and `localhost` uses
  loopback addresses without DNS. Typed refusals use the existing RPC error
  mapping. Future WebSocket, callback, and other egress adapters must use the
  same admission API.
- The HTTP adapter disables platform redirects and handles each hop explicitly.
  `sameOrigin` returns a cross-origin redirect without following it;
  `rejectCrossOrigin` fails it. A cross-origin followed hop does not receive
  authorization, cookies, or an overridden Host header. Pinned requests
  are direct and cannot reuse a client or use their pins for a different host.
- Fetch leases clients from a 64-entry LRU. Handler construction performs no
  network work and runs once per key under the cache lock. Eviction retires
  the client without interrupting an active response. Body reads use the
  engine clock for idle deadlines and enforce the caller's byte limit.
- Use platform TLS and enforce hostname and chain verification. Engine startup
  captures the trust-bundle environment through the operational knob registry
  or embedded-host snapshot, and loads each bundle path once, in order.
  `SSL_CERT_FILE` or `SSL_CERT_DIR` replaces platform roots; extra roots
  otherwise supplement them. Reject the emSign G3 key by SPKI SHA-256 whether
  the platform or configured bundle trusts it. Do not select client
  certificates. Chain building does not fetch AIA or revocation material
  outside the engine gate. The startup directory-scan rule permits only the
  trust loader's nonrecursive enumeration of explicitly configured CA directories.
- Enforce adapter boundaries with a compiled-IL architecture test, not a
  source analyzer that does not run for the product compiler. Scan actual call
  sites, including generated state machines, and exercise the rule against an
  unapproved `HttpClient` constructor. The narrowly listed pre-existing SDK
  runtime-transport, inbound listener, and test-hook adapters are not engine
  egress. Where the separate async-discipline test cannot recognize a
  compiler-generated await, suppress only its individual IL fingerprint.

## Alternatives considered

Process-global clients would mix engines with different launch policy and trust
configuration. Automatic redirects and system proxy discovery would bypass
per-hop policy. Reimplementing TLS or disabling certificate verification would
lose platform verification and is not supported.

## Consequences

Proxy selection has an explicit per-hop seam. Until routing is installed,
non-loopback requests with proxy configuration fail rather than bypass it;
offline and loopback requests never consult the seam. Environment routing,
proxy authentication, and ambient OS/PAC discovery belong to follow-up work.
Online revocation and AIA would require an admitted retrieval mechanism to avoid
introducing hidden egress.

TLS tests use a local CA and loopback server without mutating platform trust
stores. The real public emSign root and a local issued chain exercise the
distrust rule; replacement of an otherwise trusted platform chain is tested
at the validation callback.
