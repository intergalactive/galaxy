# ADR-0123: SDK session event routing and dispatch

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

The runtime delivers ordered `session.event` notifications to a connection
([ADR-0109](0109-session-event-delivery.md)). A blocked callback must not hold
up the RPC reader or prevent other sessions from receiving events.

## Decision

- Route by exact session ID on the active connection epoch. Skip unknown
  sessions before decoding the event. Use the generated event union rather
  than introducing a second .NET representation. Build the contract assembly
  for the same target frameworks as the SDK.
- On the ordered notification route, apply any nonblocking SDK state update
  and schedule the broadcast callback before enqueueing subscriber delivery.
  A blocked subscriber cannot delay later broadcast callbacks, and a blocked
  broadcast callback cannot stall subscriber delivery. Deliver subscribers in
  FIFO order on a session's unbounded, single-consumer channel. Invoke typed
  subscribers before wildcard subscribers (`On<SessionEvent>`), preserving
  registration order within each group. Log callback failures without replying
  to the notification. Report state update failures off the notification route,
  independently of broadcast work and subscriber delivery, so an application
  logging sink cannot block RPC replies. When logging is configured, one
  worker per client drains a bounded FIFO shared by all sessions. The reader
  drops new failure records when the queue is full without waiting for space,
  and the worker reports the dropped count.
- Preserve arrival order for deltas and final events. Append `deltaContent`
  into a caller-owned buffer for the corresponding message or reasoning ID.
  Final content remains authoritative. The helper also accepts the union's
  unknown variant when the wire tag identifies a delta.
- Apply root turn errors to matching pending waits after notifying
  subscribers; unscoped root errors match all pending waits. Warnings and
  subagent errors remain visible without failing waits. Preserve the remote
  stack and payload on ordinary RPC response errors and turn errors.
- Disconnecting a registered session closes its subscriptions, fails its
  pending waits with the plain or structured disconnect error, and cancels
  the session lifetime token used by tool invocations. On unexpected loss,
  reject new calls while allowing the bounded reader drain to route final
  notifications. Then close RPC and give subscribers a separate bounded
  drain so a final turn error can reach its subscribers and matching waits.
  A callback waiting on teardown cannot keep the session alive past that
  deadline. Force-stop bypasses the drain. Run cancellation callbacks off
  the teardown path. Keep the existing startup exit-code and stderr handling.

## Alternatives Considered

Running handlers inline would let application code stall the RPC reader.
Dispatching each subscriber independently would lose the order in which
callers observe events. A separate generated union for the SDK would split
type identity between the SDK and the runtime.

## Consequences

Session creation and sending register with this dispatch layer in their own
slices. Recovery, resync, prefix aliases and feature-specific broadcast
handlers remain separate. Slow subscriber delivery can accumulate queued
events; it does not apply backpressure to the runtime.
