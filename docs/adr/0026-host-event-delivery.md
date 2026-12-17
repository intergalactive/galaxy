# ADR-0026: Host Event Isolation and Delivery Acknowledgement

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

An embedder may start independent hosts in the same process, and different
hosts may have sessions with the same public ID. Event producers cannot wait
for a host or for a client to read a notification.

## Decision

- Each engine owns one host-event subscriber and one pump. Producers enqueue
  without running subscriber or transport work. The first host is the process
  default; later hosts have unique, non-reused isolation IDs carried in the
  current task context. Unisolated events reach the default and also the sole
  live isolated host, if there is exactly one. Scoped events still require the
  owning engine and use live connection/session identity, not just public IDs.
- The engine sends generated `host.event` parameters to the addressed
  connection writers. Session scope requires an attachment; connection scope
  addresses one connection. `log` goes only to an opt-in in-process record
  reader and never enters a connection writer.
- Session delivery is FIFO. A pending delivery may be accepted, acknowledged
  at handoff, or disconnected. An accepted delivery may only advance to
  acknowledged. Terminal states reject all transitions.
- A host that opts into bounded delivery has 120 seconds on the injected
  monotonic clock. The deadline runs to writer-queue handoff, not writer drain
  or a client reply. Acceptance alone does not stop it. There is no separate
  or shorter delivery timer for permission prompts.
- Deadline failure fences the registration, prevents successful idle, and
  retains the unsent head and everything after it. Re-registration installs a
  fresh delivery lifetime and reoffers the retained work in order. Stale
  delivery handles cannot hand off retained events.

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
