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

## Spec gaps

- The interaction between graceful and forced stops is unspecified. The
  first teardown attempt owns the mode and deadline; an overlapping caller
  joins that exact attempt even if it completes before the caller awaits it.
- Graceful stop resets to `Disconnected` even after a kill timeout. It is
  unspecified when to release ownership of a child whose exit is unconfirmed.
  Retain ownership until a later stop confirms exit, retrying termination
  if necessary. Refuse replacement starts while ownership remains.
- On Unix the default termination signal is `SIGTERM`; Windows has no
  equivalent for this isolated child, so use the existing handle-based
  termination after the EOF grace period.

## Choices within the spec

- An interrupted, unpublished start uses its existing forced rollback.
  Graceful stop waits for it rather than sending RPCs on a partially
  initialized connection.
- Report the stderr already captured when the write fails instead of waiting
  for more output. Record the transport error even during graceful shutdown
  until writes are intentionally suppressed. That error cannot start another
  teardown while a stop is active.

## Consequences

Only owned stdio is implemented. Socket shutdown, embedded-host teardown,
session-specific cleanup, and automatic recovery remain follow-ups.

## Amendment — 2026-12-20 ([#187](https://github.com/intergalactive/galaxy/issues/187))

A kill timeout leaves the client disconnected but still responsible for the
child. A replacement `start()` fails before spawning with S16-034. A later
`stop()` or `forceStop()` confirms exit or retries termination without
repeating transport cleanup, releasing ownership only once exit is
confirmed. A new start can then proceed.

## Amendment — 2026-12-20 ([#185](https://github.com/intergalactive/galaxy/issues/185))

This supersedes the first-stop-wins decision above. A `forceStop()` during
`stop()` interrupts the remaining graceful RPCs and waits and requests
hard termination of the owned child without waiting for a graceful
deadline. A `stop()` during `forceStop()` sends no RPCs. Overlapping calls
join one teardown; each `stop()` returns that teardown's error list. The
ownership rule in the previous amendment still applies.

The force request stays pending until the teardown commits completion.
Escalation drops any shutdown RPC not yet admitted for writing, without
sending a cancellation RPC, and preserves write failures already claimed
before writes were suppressed.
