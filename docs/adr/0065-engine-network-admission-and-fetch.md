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
  `rejectCrossOrigin` fails it. Automatic HTTPS-to-HTTP redirects are
  always refused, regardless of method, body, or replay opt-in.
  Followed cross-origin hops carry only
  `Accept`, `Accept-Encoding`, and `Accept-Language` from caller headers,
  even if a later hop returns to the original origin. An internal explicit
  opt-in is required to replay a body; method rewrites that remove the body
  still work. Reject invalid header names and control characters, keep
  framing headers transport-owned, and require any HTTPS Host header to
  match the URL authority without using it to set the TLS target. Pinned
  requests are direct and cannot reuse a client or use their pins for a
  different host.
- Fetch leases clients from a 64-entry LRU. Handler construction performs no
  network work and runs once per key under the cache lock. Eviction retires
  the client without interrupting an active response. Connections retire
  from reuse after two minutes, so even a busy pool resolves again. DNS
  queries preserve the terminal root label independently
  of allowlist normalization. Body reads use the engine clock for idle
  deadlines and enforce the caller's byte limit.
- Use platform TLS and enforce hostname and chain verification. Engine startup
  captures the trust-bundle environment through the operational knob registry
  or embedded-host snapshot, and loads each bundle path once, in order.
  `SSL_CERT_FILE` or `SSL_CERT_DIR` replaces platform roots; extra roots
  otherwise supplement them. Reject the emSign G3 key by SPKI SHA-256 whether
  the platform or configured bundle trusts it. Do not select client
  certificates. Chain building does not fetch AIA or revocation material
  outside the engine gate. Offline startup refuses UNC/device paths and,
  on Windows, mapped network drives and reparse points before opening a
  bundle or enumerating its directory. Refusal warns and never restores
  platform roots when a replacement is configured. The startup
  directory-scan rule permits only the trust loader's nonrecursive
  enumeration of explicitly configured CA directories.
- Enforce adapter boundaries with a compiled-IL architecture test, not a
  source analyzer that does not run for the product compiler. Scan actual call
  sites, including generated state machines, and exercise the rule against
  unapproved constructors, DNS calls, and generic activation. Only the
  dial adapter can call its raw DNS and socket helpers. The narrowly listed
  pre-existing SDK runtime-transport, inbound listener, and test-hook
  adapters are not engine egress. Where the separate async-discipline test
  cannot recognize a compiler-generated await, suppress only its individual
  IL fingerprint.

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
TLS tests use a local CA and loopback server without mutating platform trust
stores. An isolated platform chain policy trusts the peer in a live TLS
handshake; an unrelated replacement bundle rejects the same peer. The real
public emSign root and a live local chain exercise the distrust rule.

## Open items

- **Offline trust paths:** The trust configuration does not define whether
  remote bundle paths are allowed, how to treat filesystem aliases or
  network mounts, or whether the host allowlist should apply to filesystem
  access. Explicit UNC/device paths, mapped Windows drives, and Windows
  reparse points are refused offline. On Windows, `Path.GetFullPath` can
  touch the filesystem during short-name expansion before those checks.
  Directory enumeration and bundle import then reopen a checked path by
  name, so it can resolve differently between the check and the open.
  Either can still reach SMB. Ordinary paths on network-mounted filesystems
  are also not guaranteed local. Tracked in
  [intergalactive/galaxy#255](https://github.com/intergalactive/galaxy/issues/255).
- **Shared-fetch revocation:** The TLS contract calls for native-app
  revocation behavior but does not define cache-only checks, treatment of
  missing/stale evidence, or how CRL, OCSP, and AIA retrieval is admitted.
  The sandbox proxy's revocation rules do not cover shared fetch. Until an
  admitted retrieval path and evidence policy exist, both the platform and
  custom-root chains use `NoCheck` online and offline; AIA downloads are
  disabled. This is a known gap, not equivalent to native-app revocation.
