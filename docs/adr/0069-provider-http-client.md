# ADR-0069: Provider HTTP client on engine fetch

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

Provider requests may carry credentials and stream for much longer than the
wait for response headers. They need a bounded transport without a second
egress path or a separate pool lifecycle.

## Decision

- Use the engine fetch stack from [ADR-0067](0067-engine-network-admission-and-fetch.md).
  Each standalone turn reads only the registered proxy knobs and uses their
  effective proxy settings for both routing and the networking identity.
  It publishes one immutable proxy configuration per turn. Galaxy's environment
  writer and the capture share a lock. The process APIs do not offer an atomic
  multi-key named read against writers outside that lock, so startup capture
  and standalone turns confirm the named values in reverse order and retry on
  a mismatch. Startup capture honors explicit launch overrides. If capture
  cannot confirm the values, non-loopback routing fails closed. Writers that
  need a transactional handoff must share Galaxy's lock.
  A selected standalone turn proxy URL containing U+FFFD is a configuration
  error, not an unset proxy, whether it comes from the startup overlay or
  the inherited environment.
  The SHA-256 identity covers the HTTP proxy, HTTPS proxy and bypass variables and the
  engine's loaded trust-bundle fingerprint, including whether the bundle
  replaces platform trust. The identity partitions the engine's existing
  lazy, bounded pool. Clients keep the 4-second pool idle and 10-second
  connection timeouts.
- Follow at most 20 same-origin redirects. Return cross-origin redirects to
  the caller without contacting the destination or forwarding credentials.
  Bodyless POST and PATCH send explicit empty content to prevent the HTTP
  handler from replaying a request after it was sent but before headers arrived.
  Loopback always routes direct, subject to engine admission. Until proxy
  routing is implemented, a configured proxy on a non-loopback request
  fails with the variable name, not its value.
- Apply `GALAXY_NATIVE_HTTP_TIMEOUT_MS` (default 600,000) only until final
  response headers. Reads use a separate 700,000 ms idle deadline. Apply
  `GALAXY_LLM_RESPONSE_MAX_BYTES` (default 134,217,728) to all body reads
  and treat overflow as a configuration failure. Provider clients enable
  gzip, deflate, and Brotli decompression in the shared adapter so the cap
  counts decoded bytes. Responses with a remaining `Content-Encoding` header
  are rejected before their streams reach callers, even if its value is malformed.
- Collapse request headers case-insensitively with the last value winning.
  Lowercase response names and join repeated values, except `set-cookie`,
  whose values stay separate. Decode buffered error bodies using their
  declared charset when supported. Generic UTF-16 uses and strips the BOM,
  or defaults to big-endian without a BOM; explicit byte orders are unchanged.
  Wire headers and bodies are data for the caller, not diagnostics;
  credential acquisition owns redaction registration before dispatch.

## Alternatives Considered

A provider-specific handler could enforce its own limits but would duplicate
admission, redirects, trust, and shutdown. A single total timeout would
terminate a healthy stream after the header deadline.

## Consequences

Changes to the standalone process's proxy variables affect new turns without
replacing the engine. Embedded engines keep using their launch environment
snapshot. Trust bundles still load only at engine startup. Proxy routing,
streaming protocol parsing and provider error classification beyond the size
check remain follow-up work.
