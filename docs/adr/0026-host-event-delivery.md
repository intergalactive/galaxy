# ADR-0026: Host Event Isolation and Delivery Acknowledgement

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

An embedder may start independent hosts in the same process, and different
hosts may have sessions with the same public ID. Event producers cannot wait
for a host or for a client to read a notification. This uses the runtime scopes
and shutdown rules in [ADR-0018](0018-ids-state-scopes-and-cancellation-flow.md)
and the outbound writer and limits in [ADR-0022](0022-protocol-classifier-outbound-writer-and-limits.md).

## Decision

- Each engine owns one host-event subscriber and one pump. Producers enqueue
  without running subscriber or transport work. A separately managed session
  host pulls offers from its registration's single-slot mailbox; the pump
  does not invoke host callbacks or start a task for each offer. The first
  host is the process default. Every host has a unique, non-reused origin ID
  across process scopes in the loaded runtime, carried in the current task
  context. Events published without an engine origin reach the default and
  also the sole live isolated host, if there is exactly one. Direct engine and session
  publication enforce the same origin rules as the process bus. Scoped
  events also require the owning engine and use live connection/session
  identity, not just public IDs. Retry and handoff continue already-admitted
  work without consulting the timer or consumer's origin. Request handlers
  enter their engine's host-event origin before publishing. The pump
  belongs to the engine's shared task domain. The pump and connection
  writer start without inheriting the caller's request context and install
  the owning engine's origin before running callbacks. If writer context
  setup fails, writer admission closes and the fatal callback runs, except
  when setup throws a cancellation exception while the writer's token is
  canceled. In that case the writer completes as canceled.
  Engine close removes the subscription and requests shutdown. Async close
  rejects reentrancy from the pump before changing admission and joins the
  pump with the connection and session drains. The pump shutdown budget
  uses the caller's teardown clock. Timer setup failures are reported through
  the shutdown task so the other drains can still be joined.
- The engine sends generated `host.event` parameters to the addressed
  connection writers. When the effective contract declares this engine-handled
  notification, startup registers it for outbound lookup and feature discovery
  ([ADR-0027](0027-generated-router-and-native-handler-registry.md)).
  Both engine and session queues require that bound route for wire host
  events. Token-required transports receive wire events only after
  authentication. Producer-side eligibility checks under the bus lock read
  connection state without taking the session gate; the pump rechecks under
  the session gate at handoff. In-process logs do not require a wire route or a token.
  Session queues accept only events for their exact owning session. Session
  scope requires an attachment; connection scope addresses one live
  connection. Public session IDs are well-formed Unicode
  strings and remain unique within an engine through session close. Weak
  engine and session indexes find recipients without scanning unrelated
  connections. `log` goes only to an opt-in
  in-process record reader and never enters a connection writer. Records
  contain the payload and a snapshot of live scope IDs, not live scope objects.
  [ADR-0049](0049-process-logging-through-redaction.md) replaces raw log
  injection with structured session-scoped delivery through the redactor.
- Opaque payloads retain their original JSON under the protocol's 1,000-level
  envelope limit. The writer rejects malformed UTF-8 but preserves escaped
  lone surrogates. Generated host handlers take the payload from the
  classifier's original params token and use the repaired view for typed
  fields. Raw payload validation counts the containers already open in the
  writer. Unexpected encoding or delivery exceptions fail only the affected
  host event, including an NDJSON line whose encoded bytes before the newline
  exceed the framing limit. Failure to encode a reliable RPC frame or the final frame
  seals writer admission immediately and faults completion after flushing
  earlier writes. A callback refused during that flush is settled without
  canceling the writer; the writer fault ends the framed transport. Sink write
  and flush failures remain connection-fatal.
  Retire failed offers before posting diagnostics. A bounded diagnostic queue
  uses the shared `Trace` lock off the delivery path, isolates failures by
  listener, and counts dropped records on overflow without retaining payload
  contents. [ADR-0049](0049-process-logging-through-redaction.md) routes
  runtime diagnostics through the process subscriber. Both paths are separate
  from watchdog expiry.
- Session delivery is FIFO. A pending delivery may be accepted, acknowledged
  at handoff, or disconnected. An accepted delivery may only advance to
  acknowledged. Terminal states reject all transitions.
- A host that opts into bounded delivery has 120 seconds on the injected
  monotonic clock. The deadline runs to writer-queue handoff, not writer drain
  or a client reply. The shared `BudgetDeadline` monitors the registration's
  current FIFO head; a late timer callback cannot affect its replacement.
  The writer checks elapsed time at admission after routing locks
  have been acquired. Acceptance alone does not stop it. There is no separate
  or shorter delivery timer for permission prompts.
- Deadline failure fences the registration, prevents successful idle, and
  retains the unsent head and everything after it. Re-registration installs a
  fresh delivery lifetime and reoffers the retained work in order. Stale
  delivery handles cannot hand off retained events. Replacement checks the
  deadline even if its timer callback has not run. A watchdog arm or rearm
  failure is reported and fences only the registration that still owns
  the pending head. Session cancellation closes
  the offers and fences writer admission without marking a delivery failure.
- A live addressed connection that has not installed its first writer leaves
  the event pending. The connection buffers its addressed and global events
  only until first installation or connection close. Framed connections
  use the same writer for host events, request replies and runtime callbacks
  ([ADR-0034](0034-wire-request-cancellation-and-callbacks.md)). Host-only
  connections install their own writer and do not admit request/reply
  callbacks. Once an installed writer permanently seals admission, the
  connection is no longer a host-event transport recipient: addressed
  publications are rejected, and global and session fan-out skip it.
  Already admitted frames can still drain; sealing
  does not dispose the connection or cancel the drain. The engine retains
  connections with active writers until writer completion so shutdown can
  cancel and join them; idle connections remain weakly tracked. Direct calls
  have no outbound writer. Writer installation and attachment changes wake
  automatic session delivery. Close reports failed wakeups without interrupting
  detachment or the connection drain. A coalesced recheck also notices
  collected writerless recipients without extending the deadline. The retry
  backs off early timer callbacks on coarse clocks. If its timer cannot be
  armed or rearmed, it reports the error and leaves the head pending for the next
  routing change or registration. Partial fan-out remembers
  accepted writes by weak connection identity, so retry, live reattachment or
  re-registration does not duplicate those writes. A disconnected or detached
  connection no longer blocks handoff. Routing locks precede the delivery and
  writer-admission locks; timeout and registration changes never acquire
  routing locks.

## Alternatives Considered

Multiple readers on one queue would split delivery instead of providing
isolation. Waiting for transport I/O would let a stalled client fail a turn.
Dropping a timed-out event would allow subsequent events or idle to hide a
delivery failure.

## Consequences

The queue deliberately trades memory for nonblocking, lossless delivery during
a blocked subscriber or a failed registration. Client drain and connection
backpressure are separate. This does not add standalone host startup, host
effect routing, or session-event streaming.

The interim generation profile admits only the reviewed `host.event` scope
and pairing assertions; it does not enable conditional schemas generally.
The generated scope DTO stores `type` as a JSON value, and the engine writes
the string `global` with no ID, `session` with only `sessionId`, or
`connection` with only `connectionId`. Pairing events are validated against
their connection-only and payload rules before enqueue.

The protocol does not specify the exact 120-second tie or whether unisolated
events stop reaching the default when an isolated subscriber exists. This
design treats 120 seconds as expired and preserves default delivery alongside
the sole isolated subscriber.
