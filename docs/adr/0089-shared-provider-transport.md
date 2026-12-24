# ADR-0089: Shared provider transport primitives

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Provider dispatch owns the request and its credential lease. Wire reducers
need common SSE framing, error classification, response hints and cancellation
without duplicating HTTP behavior.

## Decision

- Keep SSE framing and transport policy in `Galaxy.Base.Network`. Parse
  complete UTF-8 lines across arbitrary chunk boundaries, ignore comments,
  and recognize the done sentinel and framed or unframed API errors. Route a
  successful JSON response to buffered completion and a non-success response
  to the existing bounded body reader. Reducers decide whether a stream has
  enough semantic evidence to finalize and pass that evidence to the parser.
  Speculate about unframed JSON only outside a pending SSE event; a blank
  line must still dispatch that event even after an unknown field.
- Use fixed limits: 1 MiB per UTF-8 SSE line before its line ending and
  4 MiB per accumulated event payload including join newlines. An
  unterminated line at the limit also fails. The event limit also bounds
  multiline unframed diagnostics. These parser limits are separate from the
  HTTP response-wide limit. Report either failure as an incomplete stream
  with its own reason (S06-090 for lines, S06-091 for events). A terminal
  limit failure prevents successful completion even after valid frames.
  It carries completed frames from the same chunk for delivery
  before the failure, unless the caller cancels during delivery. See
  [#323](https://github.com/intergalactive/galaxy/issues/323).
- Carry an explicit TLS close signal. `HttpClient` cannot vouch for TLS
  shutdown, so its signal remains unknown and Responses needs a terminal
  event when otherwise depending on EOF for finalization. See
  [#321](https://github.com/intergalactive/galaxy/issues/321).
- Capture retry, request-ID and gated quota metadata. Canonical
  `x-request-id` takes precedence over provider aliases. Keep errno and
  connect-stage information from the HTTP stack without exposing platform
  exception text that may contain raw wire data.
- Use a clock-driven retry delay. Exponential backoff uses 80–120% jitter
  before capping. A server hint prefers milliseconds over seconds or an
  HTTP date; optional jitter adds up to 20%. Do not retry on a hint beyond
  the cap or a delay outside the remaining budget. A zero-delay rate limit
  has a one-second minimum. Reject hints beyond the timer's range, even if
  the configured cap and budget would allow them.
- Assign numeric transport IDs independently of provider-visible request
  IDs. Hosts reserve an ID and optional cancellation alias before dispatch.
  Keep the registration through body consumption. Explicit cancellation
  also signals the supplied run source; connection closure signals its
  requests without affecting other owners. Cancelling a live response
  closes its transport, and caller cancellation takes precedence over an
  elapsed deadline. Engine shutdown joins any response cleanup already in
  progress.

## Consequences

Provider-specific reducers and retry scheduling can use these primitives when
their transport paths land. The SDK's fixed shutdown-detach waits are not
reconnects. Circuit breaking remains separate.
