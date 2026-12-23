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
  published outcome. The process watcher records and publishes child exit
  synchronously on that clock: a pre-deadline exit wins even if its task
  has not resumed, and an exit at or after the cutoff cannot replace timeout.
- Strip the effective TCP token from child diagnostics before the SDK stores
  or echoes them. The filter recognizes the literal UTF-8 token across
  read boundaries on both streams and cannot recreate the token across a
  redaction marker. Live diagnostic snapshots omit unresolved token prefixes;
  a confirmed EOF flushes them as ordinary output.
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

- An owned launch dials its effective bind host on the announced port.
  It defaults to IPv4 loopback. `--host value` and `--host=value` pass through
  unchanged; the last value wins, and a wildcard is dialed via the same
  address family's loopback. A missing value is an SDK options error; the
  runtime reports invalid or unavailable bind addresses. The standalone
  runtime now rejects all non-loopback bind addresses, including wildcards
  ([ADR-0097](0097-session-directory-and-loopback-tcp.md)). The port announcement
  must end in a newline and contain a decimal port from 1 through 65535;
  a malformed line does not trigger a connect.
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

## Amendment — 2026-12-20 ([#179](https://github.com/intergalactive/galaxy/issues/179), [#212](https://github.com/intergalactive/galaxy/issues/212), [#187](https://github.com/intergalactive/galaxy/issues/187))

The 30-second `connect` reply deadline is separate from readiness and transport
dialing. Owned TCP continues to capture the stdout tail after readiness so
the handshake timeout can include both output tails. See
[ADR-0057](0057-sdk-start-and-force-stop.md) for S16-025 and the replacement
of the interim `-1` exit code with S16-032 or `unknown`, as applicable.

A refused or reset dial before its ten-second cutoff fails immediately with
S16-033 and the socket error as its cause, without retry. S16-026 is reserved
for an expired dial deadline. A peer reset or close-wait expiry during stop
still counts as connection loss, not as a stop error, including a reset while
waiting for `runtime.shutdown`. If the owned child
survives termination, [ADR-0060](0060-sdk-graceful-stop.md) describes how
ownership is retained and replacement starts are refused.
