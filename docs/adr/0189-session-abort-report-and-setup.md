# ADR-0189: Claim session abort before signalling cancellation

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

An attached participant can abort another participant's run. The abort races
send admission, a drainer that has reserved an item but not yet installed the
run token, and the run's durable end receipt. A pending client request can
also race an answer or publication.

## Decision

- `session.abort` works on the resolved session, not the connection. Under
  the session event writer's write lock it advances the message admission
  fence, clears queued work except memory, and claims the drainer's single
  abort report. No work means no report, but still advances the fence. Deferred
  batch producers can supply the fence captured when their work was scheduled.
- Commit the durable `abort` and ephemeral `session.info` together before
  signalling the main and lifecycle tokens. The drainer owns the abort claim
  through retirement; run finalization only records the outcome and does not
  publish a duplicate report. The run end receipt remains the boundary for
  classifying an abort as belonging to that run. As in the session-events
  specification (§5.2d, §5.3, §6.5), the abort bit is on the two idle records
  and the settlement receipt, not the reason, notice, or turn-end payload.
- If a queue reservation exists but the main token does not, retain the setup
  signal and reason until that run installs its token. Signal the new token
  before returning it. Discard an unconsumed setup abort when the reservation
  finishes so it cannot spill into the next item.
- Claim pending interactions before signalling cancellation. An interaction
  whose request reached the event log gets its completion event before its
  waiter is released; an unpublished request gets no orphan completion event.
  Request IDs, publication, and waiters remain one-to-one.
- Use the drainer's existing idle epoch and coupled settlement receipt even
  when there is no active drain. Wait for abort cleanup before claiming idle,
  and leave background leases and newer work subject to their ordinary idle
  checks. Session-owned hooks can add lifecycle queues, compaction, background
  teardown, autopilot settlement, and notification waits as they gain owners.
