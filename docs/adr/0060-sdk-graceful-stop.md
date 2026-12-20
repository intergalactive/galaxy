# ADR-0060: .NET SDK graceful stop and stdio write loss

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

[ADR-0057](0057-sdk-start-and-force-stop.md) established the SDK's owned-child
lifecycle. The standalone runtime exits after flushing its shutdown reply, and
also treats stdin EOF as a shutdown request
([ADR-0052](0052-standalone-stdio-executable.md)).

## Decision

- Fence starts and session initialization immediately, cancel recovery, and
  run session detach before disconnecting sessions. Each session gets up to
  three disconnect attempts, with 100 ms and 200 ms backoffs. All sessions
  share a ten-second clock budget; a closed connection makes detach failures
  irrelevant. No sessions are registered yet.
- Send `runtime.shutdown` only on a live, owned connection. Use a ten-second
  deadline on the existing ordered RPC engine without cancelling the request
  on the wire. Then suppress writes, close the RPC connection without flushing
  buffered writes, and close child stdin. Give EOF ten seconds before sending
  the default termination signal and waiting at most another ten seconds.
  Let the existing stderr pump own and close its pipe exactly once, and keep
  child ownership until exit is confirmed.
- Return shutdown, signal, final exit, and cleanup failures in a read-only
  list. An expired EOF wait is not itself an error: it triggers termination.
  `DisposeAsync()` joins graceful stop and discards its error list.
- Treat a stdin failure before expected teardown as transport loss. Fail
  pending calls with the cause and the buffered stderr tail, record the
  error, and close RPC without trying the pipe again. Process exit suppresses
  writes without preventing stdout from draining already-flushed replies.

## Spec gaps and conservative choices

- The interaction between graceful and forced stops is unspecified. The
  first teardown attempt owns the mode and deadline; an overlapping caller
  joins it rather than sending another signal or RPC. An interrupted,
  unpublished start uses its existing forced rollback; graceful stop waits
  for it rather than sending RPCs on a partially initialized connection.
- If the child still has not exited, the client stays in `Error` rather than
  allowing a replacement. A later stop can retry or confirm exit.
- On Unix the default termination signal is `SIGTERM`; Windows has no
  equivalent for this isolated child, so use the existing handle-based
  termination after the EOF grace period.
- No public loss-error accessor or exact diagnostic is specified. The
  transport error is retained internally until stop resets the client and is
  also delivered to pending RPC callers. It snapshots stderr already captured
  at write failure, without delaying notification for more output.

## Consequences

Only owned stdio is implemented. Socket shutdown, embedded-host teardown,
session-specific cleanup, and automatic recovery remain follow-ups.
