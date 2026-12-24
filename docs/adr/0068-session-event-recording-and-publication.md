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
- After releasing the guard, an emitter settles its ticket and signals a
  single owned publication worker for that generation. The worker publishes
  the ready prefix, skips dropped reservations, and does not inherit request
  cancellation. Close rejects new admissions, then drains committed tickets
  while the generation is still registered before closing the feed and
  removing the route. Explicit host shutdown joins those session closes
  under the shutdown deadline and reports failure if the join faults or
  times out. A host handoff joins the original record's ticket.
- The registry owns the publisher; each sequencer deduplicates by ID and
  hands off to that publisher. It offers durable records to the optional
  writer first, then notifies telemetry and recorded subscribers. If opening
  or offering to the writer fails, the affected ticket and drains covering
  that ticket fault; the event is not fanned out or claimed as published.
  Later tickets remain independently publishable. The durable writer owns
  disk retry after accepting handoff. Subscribers enqueue without executing
  their readers inline. The queue warning uses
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

## Decision update — 2026-12-22

[#264](https://github.com/intergalactive/galaxy/issues/264) fixes the raw
host emission contract. A request takes `sessionId`, `eventType`, object
`data`, and optional `ephemeral` and `agentId`. It does not accept a
caller-supplied envelope `id`, `timestamp`, or `parentId`. The core assigns
the envelope fields, records a new occurrence even when the request is
identical to a previous one, and returns `{id}`. Only forwarding an existing
record reuses its ticket and ID.

An inactive or unknown session produces S02-004. An empty `eventType`,
non-object `data`, or an extension's attempt to emit another event type
produces `-32602` without recording anything. An extension may only emit
`session.custom_notification`, which is ephemeral and carries no `agentId`.

[ADR-0070](0070-in-process-event-subscriptions-and-order-goldens.md)
defines the bounded typed feed layered on ordered publication.

## Update — 2026-12-24

Raw host emission checks session liveness under the routing transaction
gate when acquiring its admission lease. A cancelled session open token
makes the session inactive for new raw emissions even if the request itself
is not cancelled ([intergalactive/galaxy#347](https://github.com/intergalactive/galaxy/issues/347)).
Forwarding an existing record still joins its original publication ticket;
it does not require a new emission admission.
