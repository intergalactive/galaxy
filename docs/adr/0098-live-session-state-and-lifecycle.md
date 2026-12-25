# ADR-0098: Live session state and lifecycle

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

One live session needs a single source of state without exposing partial setup
to clients. Routing already owns generation fencing and the engine transaction
gate ([ADR-0065](0065-session-routing-and-lock-ownership.md)). The event core
already owns the conversation reducer
([ADR-0087](0087-conversation-event-projection.md)), and the turn driver owns
run admission ([ADR-0085](0085-turn-loop-and-cancellation.md)).

## Decision

- The routing registry owns one `LiveSession` per generation, using the
  existing session state reader/writer lock. Its fifteen named state groups
  declare their owner and intended durability in code. These declarations do
  not write state to disk. The conversation group uses the event core's
  existing projection; the queue and turn group uses the existing turn driver.
- Construction takes its own lifecycle write guard and rejects calls that
  already own that guard, unless they supply the matching construction operation
  ([ADR-0110](0110-kernel-session-construction.md)). It reserves both IDs before host preparation. Public and native
  lookup and request/event admission ignore the reservation. Host preparation
  runs outside the registry transaction gate under a private lifetime lease
  that keeps resources alive during shutdown. The lease is released before
  activation or rollback. Commit stages `session.start` (unless suppressed) without
  exposing it to history, listeners, or either event feed. After activation,
  commit updates history, calls listeners, and offers the start to broadcast
  subscribers before releasing the transaction gate. It releases the recorded
  feed's publication ticket outside the state write guard. Commit rechecks
  cancellation immediately before activation. Normal emission
  cannot write a root `session.start`.
- The only transitions are `Constructing → LiveUnsaved`,
  `Constructing → Disposed` (rollback), and `LiveUnsaved → Disposed`. Mutation
  requires the matching registry key and generation. Rollback drains staged
  owned work without holding the construction lifecycle guard. It disposes
  providers and releases both IDs only after that drain, and completes
  before returning the construction error. The final drain starts on the
  default scheduler, independent of the caller's context. Disposal waits for admitted work,
  publication, and state readers to drain. It waits for the session write
  guard outside the transaction gate.
- A typed service key represents an optional contribution. Looking it up
  before installation returns the same compiled-out result as an absent
  runtime feature; lookup never creates an implementation. The session
  directory context is distinct from the reserved slot for a resolved
  workspace.
- The provider owns its credentials in an in-memory marker type. The marker's
  converter rejects reads and writes, including when nested in a JSON value.
  The provider unwraps credentials only to build outbound request headers.

## Consequences

The in-memory registry is a routing index, not a session listing. No unsaved
session is a listing candidate, and this decision adds no persisted, cold, or
deleted state. Session record writing and replay are separate work. Mixed
durability flags describe group-level possibilities; unclassified identity
fields remain transient pending
[intergalactive/galaxy#341](https://github.com/intergalactive/galaxy/issues/341).
