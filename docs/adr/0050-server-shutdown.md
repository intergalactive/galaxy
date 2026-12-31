# ADR-0050: Engine server shutdown

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

Protocol §§6.1 and 6.8 and Hosting §§6.4 and 9.3 require a shared shutdown
operation. The engine must clean up before it replies, but an embedder must
remain alive and retain control over final host release.

## Decision

- `runtime.shutdown` goes through the generated native router. Token-gated
  callers must be authenticated, and the engine must have queued their
  successful `connect` reply. Shutdown does not require local authority.
  The lifecycle host authorizes each caller, then the engine starts or joins a
  single owned shutdown worker. `force` does not alter non-daemon shutdown.
- Latching and session adoption use the same gate. Request-phase reads are
  volatile; producers do not take the session gate under the host-event bus
  lock. Only the existing cleanup exceptions are admitted. The preparation
  exceptions apply while the host prepares an attempt. Closing a connection
  during server shutdown still reports orphaning but does not reap sessions
  out of order.
- After preparation, walk a snapshot ordered by ordinal public session ID.
  Wait for each session's admitted handlers, including wire after-response
  work, before disposal.
  Matching settlements use a separate lease gate that stays open during
  disposal. When the disposer exits, seal that gate and drain its handlers
  before closing the session or releasing host resources. Close with
  `ServerShutdown`, continue past individual failures, and report the first.
  Completed sessions are gone; unfinished sessions can be retried. Once a
  resource is released successfully, retries skip its disposer. Session logs
  transfer to the bounded host mailbox at admission (ADR-0049), so closing a
  session does not drop accepted records. After the host's shutdown stage,
  use a queue barrier to drain pending host events without stopping the pump
  or closing the log mailbox. Cache only a successful result.
- The ordered writer signals `ServerShutdown.ReplyFlushed` only after a
  successful framed shutdown response reaches the sink and its flush
  completes. A failed write or direct call does not signal it. No listener
  or process-exit policy lives in the engine. The embedder closes its
  connections and explicitly calls `HostShutdownAsync`. Host shutdown and both
  disposal paths share one teardown claim under the session gate. The claim
  prevents retries and gives the current
  attempt's owned scope, including cancellation callbacks, up to five seconds
  to drain before removing the host. Async disposal joins the claim outside
  the gate. Calls from inside the finalizer do not join their own teardown.
  Other calls that wait for teardown must run outside engine-owned work.
  Async disposal waits for finalization before starting drain waits and reports
  a finalizer failure only after joining the drains.
  An explicit host shutdown seals and drains the event pump, closing the
  log mailbox but leaving accepted records readable. If finalization and
  draining both fail, report the finalizer failure. Plain disposal still
  cancels the pump. Process log sinks are owned and drained separately.
- `ServerShutdownAsync` shares the operation and anchors its 30-second
  deadline and 35-second drain cutoff to one monotonic start. The deadline
  callback races completion. If it wins, it arms the original 35-second cutoff
  before requesting nonblocking cancellation. Concurrent final teardown can
  shorten but cannot extend the shared cutoff.
  `ServerBeginShutdown` can latch admission without starting a worker.
  Connection closure and last-owner loss are lifecycle notifications, not
  host effects.

## Alternatives considered

Closing the engine immediately on the wire request would close its own reply
writer and prevent retries. Starting one teardown worker per caller would
race disposal and return different results to concurrent callers.

## Consequences and specification gaps

- The contract does not assign cancellation ownership to concurrent wire
  callers. The initiating request can cancel the shared attempt; cancelling a
  joining request only cancels its own wait. The embedding deadline can cancel
  the attempt it joined. A retry never overlaps an attempt still running.
- The deadline says to stop waiting after the drain but also says that
  finalization cannot race shutdown. A disposer that ignores cancellation
  cannot satisfy both. After the drain expires the API returns `false`; host
  removal may proceed, but the cancelled worker cannot enter another
  lifecycle stage when that disposer eventually returns.

## Amendment — 2026-12-20 (#137, #139)

The engine now owns the attempt from publication through cleanup. Cancelling
or disconnecting a wire caller, including the initiator, ends only its wait.
An embedding deadline can cancel the joined attempt. Failed or cancelled
attempts are not replaced until their worker and cancellation callbacks stop.

Each embedding call measures its 30-second deadline and five-second drain
from its own start, including waits for the routing gate and prior work. Only
success before the deadline counts. The drain never converts a timeout to
success. Work that outlasts the drain remains engine-owned but cannot start
another shutdown stage or change a caller's result. Host finalization can
proceed without waiting. When fenced work ends, the attempt logs the
`Shutdown work ended.` process warning (#138); see the late delivery update
below.

Same-engine shutdown awaited from an active request handler, callback,
after-response hook, or host-event callback fails before latching or joining.
Wire requests report the plain S02-023 error; the in-process API returns
`false`. The in-process API also rejects shutdown awaited by an active
engine-owned worker. Captured context no longer counts once its invocation
or worker has ended. Framed notification and writer pumps are infrastructure:
only active notification handlers, sink writes and flushes (including receive
callbacks), and reply-flushed observers count as engine work.
A close hook may initiate engine disposal but does not wait for finalization or
drains that depend on the hook returning.

Settlements admitted before disposal are drained before the disposer runs.
Settlements admitted during disposal are sealed and drained before shutdown
advances. Cancelling the drain does not discard those leases: a retry must
drain them before proceeding.

The stop barrier also includes session-close drains the attempt starts or joins.
A caller can leave at its own cutoff without letting a retry overlap those
callbacks. Routing-gate contention uses one shared waiter per engine;
individual callers can leave that wait or a pending authorization without
cancelling engine work.

## Late fenced-work diagnostics (#234)

Each launched host retains its own stderr diagnostic destination, whether or
not it obtained the normal process stderr registration. A fenced-work warning
still follows process log-level, redaction, and file logging rules. Once host
finalization is claimed, its stderr copy uses the host's destination, not
another host's registration.

The shared writer dispatches held warnings only after the actual normal stderr
drain for that host, even if host shutdown stopped waiting at its deadline
([ADR-0051](0051-embedded-host-start.md)). Late warnings do not count toward
that drain or delay completion of `host_shutdown`. Normal host retirement
does not revoke the diagnostic destination.

Late delivery is best effort. A bounded process-wide admission budget covers
warnings held for retirement and those queued at a writer. Explicit process
stderr stop revokes this admission and discards all late records that have not
claimed a write. It does not join any late write already in progress or wait
for fenced work. This does not change the normal stderr drain or startup
diagnostic policies.

## Update — 2026-12-29 (#215)

A cancellation callback owns the work it starts until the callback returns.
While a domain's cancellation runner has restored a callback's captured frame,
shutdown of that domain is rejected from any work that inherits the frame,
including a sync-over-async helper the callback waits on. Such a call fails at
once instead of waiting for the callback until the embedding deadline. Once
the callback returns, its scheduled work can join shutdown again. Ownership
follows the captured frame, so other work that inherits the same completed
worker's frame is also rejected while that callback runs. A callback captured
without a frame is still identified only by its runner task.
