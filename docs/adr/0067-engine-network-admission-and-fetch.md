# ADR-0067: Engine network admission and shared fetch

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
  the client without interrupting an active response. Engine shutdown
  cancels requests and closes open responses, including on retired or
  exclusive clients. It refuses new leases and cancels independent connect
  attempts, checking again after DNS before dialing. Transport cleanup does
  not wait for cancellation callbacks; engine finalization observes their
  completion. Connections retire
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
  certificates. Platform and custom-root trust checks use only cached
  revocation evidence and any stapled response exposed by the TLS backend.
  Known revocation fails the connection; missing or stale evidence does
  not. Neither check requests CRL, OCSP, or issuer downloads, regardless
  of engine mode. On macOS, [managed `Offline` enables network retrieval][apple-chain],
  so the managed chain disables downloads and revocation and an Apple
  Security policy checks the accepted path with network access disabled.
  Offline admission governs connections the runtime opens, not file reads.
  Startup reads configured bundle files and directories as supplied, even
  on network filesystems. Load failures warn without restoring platform
  roots when a replacement is configured. The startup
  directory-scan rule permits only the trust loader's nonrecursive
  enumeration of explicitly configured CA directories.
- Enforce adapter boundaries with a compiled-IL architecture test, not a
  source analyzer that does not run for the product compiler. Scan actual call
  sites, including generated state machines, and exercise the rule against
  unapproved constructors, DNS calls, UDP sends, legacy `WebRequest` and
  `WebClient` entry points, and generic or `Type`-based activation. Only the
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

## Update (2026-12-24): Fetch shutdown ordering

Give each admitted HTTP send an independent shutdown signal while it waits
for headers or opens the response body. Shutdown signals these sends and
closes published responses without waiting for the shared request
cancellation callbacks. A blocked proxy callback cannot keep an earlier
header wait open. Async shutdown waits for each send to release its client
lease or hand it off to a tracked response. Synchronous disposal does not
wait for send cleanup. Client eviction still preserves active leases.

Claimed engine close starts fetch shutdown before running connection close
hooks or host finalization, so a finalizer can join a pending fetch. Engine
teardown still joins fetch cleanup and observes cancellation callback failures.

## Consequences

Proxy selection has an explicit per-hop seam. Until routing is installed,
non-loopback requests with proxy configuration fail rather than bypass it;
offline and loopback requests never consult the seam. Environment routing,
proxy authentication, and ambient OS/PAC discovery belong to follow-up work.
TLS tests use a local CA and loopback server without mutating platform trust
stores. An isolated platform chain policy trusts the peer in a live TLS
handshake; an unrelated replacement bundle rejects the same peer. With
either a supplemental or a replacement bundle that trusts it, a
localhost-only certificate fails a live handshake to `127.0.0.1`. The real
public emSign root and a live local chain exercise the distrust rule.
On macOS, the managed TLS callback supplies certificates, not the peer's
native trust object or its stapled OCSP response. The separate cache-only
evaluation therefore uses evidence available to the OS trust service.
Before managed validation, the TLS backend calls
`SecTrustGetCertificateCount` on its private peer trust object. This can
trigger evaluation under the native SSL policy, which allows AIA issuer
downloads by default. The runtime cannot change that object's network
policy before this call, so macOS can fetch issuers before the separate
cache-only check runs, even in offline mode. Tracked in
[intergalactive/galaxy#259](https://github.com/intergalactive/galaxy/issues/259).

[apple-chain]: https://github.com/dotnet/runtime/blob/v11.0.1/src/libraries/System.Security.Cryptography/src/System/Security/Cryptography/X509Certificates/ChainPal.Apple.cs#L628-L648

## Update (2026-12-24): Apply cache-only policy at the macOS peer-auth break

The shared-fetch adapter uses Apple's Secure Transport client for macOS
HTTPS origins and HTTPS proxies. The public server-authentication break gives
Galaxy the peer trust before Secure Transport evaluates it. Disabling network
access on that object is mandatory before even reading its certificate count;
failure to apply the policy terminates the handshake. Hostname, server
certificate usage, roots and distrust are checked before the handshake may
continue. The accepted path is then checked for revocation without network
access. Intermediates from the configured bundle are added to the handshake
trust so that this check can still use available stapled evidence.

The macOS issuer test checks that validation rejects a missing intermediate
without requesting it, whether or not the engine is offline. A separate URL
on the same listener verifies that a real issuer download is recorded.
[Security.framework permits, but does not guarantee, issuer retrieval][apple-fetch]
when fetching is enabled, so the control does not depend on a native trust
evaluation completing the chain.

[apple-fetch]: https://github.com/apple-oss-distributions/Security/blob/main/trust/headers/SecTrust.h

The adapter still uses .NET for HTTP/1.1 framing, pooling and CONNECT. The
macOS TLS layer runs over the already-admitted TCP or CONNECT stream; it has
no dial or resolver of its own. For a response delimited by connection close,
an EOF between TLS records ends the body; an EOF inside a record fails the
read. A proxy certificate failure remains a TLS error rather than a retryable
connection error. Secure Transport supports TLS 1.2, the
default .NET macOS backend's upper limit at the time of this decision.
Galaxy does not select .NET's opt-in Network.framework backend for these
connections: it also reads the peer trust before the managed callback.
Windows and Linux keep their existing TLS path.
