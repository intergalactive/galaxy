# ADR-0050: Engine server shutdown

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

Protocol §§6.1 and 6.8 and Hosting §§6.4 and 9.3 require a shared shutdown
operation. The engine must clean up before it replies, but an embedder must
remain alive and retain control over final host release.

## Decision

- `runtime.shutdown` goes through the generated native router. The lifecycle
  host authorizes each caller, then the engine starts or joins a single owned
  shutdown worker. `force` is accepted but does not alter non-daemon shutdown.
- Latching and session adoption use the same gate. Request-phase reads are
  volatile; producers do not take the session gate under the host-event bus
  lock. Only the existing cleanup exceptions are admitted. The preparation
  exceptions apply while the host prepares an attempt. Closing a connection
  during server shutdown still reports orphaning but does not reap sessions
  out of order.
- After preparation, walk a snapshot ordered by ordinal public session ID.
  Close with `ServerShutdown`, continue past individual failures, and report
  the first. Completed sessions are gone; unfinished sessions can be retried.
  Call the host's shutdown stage and drain the existing host-event pump even
  after a session failure. Cache only a successful result.
- The ordered writer signals `ServerShutdown.ReplyFlushed` only after a
  successful shutdown response reaches the sink and its flush completes. A
  failed write does not signal it. No listener or process-exit policy lives in
  the engine. The embedder closes its connections and explicitly calls
  `HostShutdownAsync`. That call claims teardown once, removes the host,
  invokes finalization, and drains accepted host log records. There is no
  separate process-log sink or telemetry owner to flush yet.
- `ServerShutdownAsync` shares the operation and uses the engine clock for its
  30-second deadline and five-second cancellation drain. `ServerBeginShutdown`
  can latch admission without starting a worker. Connection closure and
  last-owner loss are lifecycle notifications, not host effects.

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
