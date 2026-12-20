# ADR-0062: .NET SDK TCP and external runtime connections

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

The standalone runtime has a TCP listener ([ADR-0061](0061-standalone-tcp-listener.md)).
The SDK already validates owned TCP and external TCP options. It needs to
connect either without duplicating RPC framing, dispatch, or lifecycle logic.

## Decision

- Launch owned TCP with the same isolated process launcher as stdio.
  Supply `--port`, defaulting to zero, and give the child EOF on stdin.
  Send the caller's token or a fresh UUID per launch in the child's
  `GALAXY_CONNECTION_TOKEN` and in `connect.token`, never in launch arguments.
  An external connection uses only its explicitly supplied token.
- Read the announced port from a complete, case-insensitive stdout line
  beginning with `listening on port ` or `Runtime listening on port `.
  Continue draining stdout after readiness. Keep the existing nonblocking,
  prefixed stderr echo and full startup stderr for process-exit diagnostics.
  The readiness deadline is 30 seconds; TCP connect gets a separate
  ten-second deadline. Both use the SDK clock. Each stage latches its first
  published outcome; a signal observed at or after the cutoff cannot displace
  the timeout, and a delayed continuation does not probe for a later exit.
- Strip the effective TCP token from child diagnostics before the SDK stores
  or echoes them. The filter recognizes the literal UTF-8 token across
  read boundaries on both streams. An unresolved token prefix at the end of
  a capture is omitted rather than printed.
- Hand both forms to the existing framed RPC engine and its single ordered
  writer. The external forms accept an explicit TCP port; `http://` is an
  address alias, not a protocol upgrade. External connections never launch a
  child or send `runtime.shutdown` during teardown.
- Graceful stop uses the existing owned-only shutdown RPC. It then stops
  RPC, half-closes TCP, drains peer bytes for up to ten seconds, and closes
  the socket. Child exit skips or ends the socket drain. Reuse the two
  ten-second process exit and termination budgets and retain the child
  handle if exit remains unconfirmed. Forced stop destroys the socket
  without a half-close wait.

## Spec gaps and conservative choices

- An owned launch always dials IPv4 loopback on the announced port,
  matching the standalone listener default. Reject `--host` and `--host=…`
  in the caller's launch arguments during client construction, so the listener
  cannot bind an address the SDK does not dial. Use `ForUri` for an externally
  configured listener. The port announcement must end in a newline and
  contain a decimal port from 1 through 65535; a malformed line does not
  trigger a connect.
- Startup faults with no available process exit code use `-1` and preserve
  the underlying exception. A refused socket connect reports a startup
  exception with its cause; only a missed deadline uses the timeout text.
  Readiness timeouts append separately labeled, nonempty tails, each capped
  at 8 KiB and displayed without trailing line breaks. Stdout EOF alone is
  not evidence that the process exited.
- A peer reset or an expired socket close wait is equivalent to losing the
  connection for teardown: destroy the socket and continue. A timeout
  waiting for the child after requesting termination is still recorded.
- A server application need not accept for the kernel to complete a TCP
  handshake. The connect-timeout test uses an injected pending dial rather
  than depending on backlog behavior or a remote address.

## Consequences

The SDK supports owned and external TCP with Content-Length or NDJSON
framing. URI connections are plaintext; use only trusted networks.
WebSocket, Unix domain socket, and named-pipe transport remain follow-ups.
