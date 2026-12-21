# ADR-0068: Session Event Recording and Publication

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

Event producers can race, and a request can be cancelled after recording an
event. Persistence, telemetry and recorded subscribers need the same order
without holding the session write guard or waiting for a host or client.
This builds on [route generations and lock ownership](0065-session-routing-and-lock-ownership.md)
and [owned background work](0008-executors-owned-tasks-and-async-discipline.md).

## Decision

- Each route owns an event core and an ordered publication queue for its
  registry generation. The emit operation takes an admission for that route,
  acquires the bounded session write guard, and reserves a publication ticket
  under the core publication lock. It assigns the event's sequence and
  updates the durable list and first-occurrence cursor index under the core
  state lock. Only public durable events become parents.
- Synchronous listeners and the completion hook run under the core publication
  lock. They may inspect state but must not block, emit or reenter the
  publication lock. The in-process broadcast enqueues under that lock; the
  recorded feed is separate and enqueues after the session guard is released.
- Releasing the guard before settling the ticket makes it safe for the first
  ready caller to publish a contiguous prefix. The publisher cancels dropped
  reservations and does not consult the request token after recording.
  Generation checks fence stale work. A host handoff of an already recorded
  occurrence joins its original ticket; it does not emit a second event.
- The registry owns the publisher; each sequencer deduplicates by ID and
  hands off to that publisher. It offers durable records to the optional
  writer first, then notifies telemetry and recorded subscribers. Subscribers
  enqueue without executing their readers inline. The queue warning uses
  elapsed monotonic time and the recorded subscribers' backlog; the pending
  ticket limit is separate. A drain waits for the tickets reserved when it
  was called, not for client delivery or disk flush.
- A detached host consumer runs in an owned task and awaits each round trip
  before starting the next. Trusted host emission requests enter the same core
  after JSON surrogate repair. The untrusted extension path does not get
  arbitrary emission access.

## Alternatives Considered

Publishing under the session guard would expose emitters to consumer latency
and reentrancy. Publishing immediately on each producer after unlocking would
allow a faster producer to overtake an earlier recording. A background task
per publication would add scheduling overhead without imposing an order.

## Consequences

The in-memory log works without a durable writer. Recorded subscribers and
host delivery have separate consumption lifetimes from ticket publication.
This decision does not add the persistent log, public event externalization,
connection delivery gates, replay, or lag-aware typed subscriptions.
The [publication architecture tests](../../test/Galaxy.Architecture.Tests/EventPublicationTests.gs)
exercise concurrent emitters, cancellation, queue pressure and detached delivery.
