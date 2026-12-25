# ADR-0110: Session construction in the kernel

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

The kernel must create an in-memory session without exposing an incomplete
route or a start event that may still roll back. The lifecycle writer must
cover the ID check and reservation, but cleanup must be able to acquire it.
This extends [ADR-0098](0098-live-session-state-and-lifecycle.md).

## Decision

- `session.create` enters one core create operation. Later entry points can
  supply normalized options to that operation. Standalone prepares the
  configured session; core owns its registry entry, attachment, and response.
- Validate general options before taking the request writer. `availableTools` is
  required; `[]` chooses an empty tool surface. The optional tool-handler seam
  rejects requests for unavailable tools until the tool-policy implementation
  is installed. Runtime children inherit the creator's policy and may narrow
  it; adopting a live session cannot bypass that ceiling.
- Under the lifecycle writer, refuse folder trust for an already-live ID first.
  Then require a nonempty session `model` for the exclusive `provider` form
  before construction or attachment. Omitted or empty values return
  `-32602` (SX-017), even when `provider.modelId` is set. Public resume must
  enforce the same check before reading a persisted selection or attaching.
  The `provider_config` fallback is for internal model resolution only.
- Alias the connection/request lock to a new session ID before reserving it.
  When an ID already has a canonical writer, pin that writer before releasing
  the request writer. Under the canonical writer, adopt an existing live
  descriptor without emitting a start or granting folder trust. Retire the
  request key when its operation ends; it does not share the canonical
  session pin's lifetime.
- An operation with the matching writer may construct the live session. On
  failure, mark the reservation closing under the writer, release the
  writer, then await rollback. The closing reservation protects both IDs
  until the event core, host work, and registration are retired. Direct
  construction without an operation still rejects inherited writers. A
  queued shutdown makes its close decision under the writer but joins
  teardown only after releasing it.
- Commit `session.start` as the first root event with the runtime identity and
  the authoritative initial selection. Publish it and the attachment only
  after the outer host construction succeeds. Keep the event core in memory;
  no event writer or session directory is created. Do not assign or advertise
  a local context if the session directory is disabled.
- Apply the creating connection's event filters when installing its new
  subscription, including live adoption. Protocol §§10.3–10.4 filter by
  recipient and order the initial live events after a successful create reply.
  Overlapping creates on one connection for one session claim the same attachment
  and share its live-event backlog, not their dispatch-token notification
  queues. The first successfully enqueued reply opens that backlog; discard
  the attachment only if all claims fail. An already committed attachment
  is not gated again or reconfigured by a duplicate create.

## Consequences

Cold resume can use the same operation-owned construction with the canonical
writer. It does not need to release that writer between checking and reserving
the ID. The close-side lifecycle hooks do not add close RPCs in this slice.
SessionFs association, durable history and in-use locks remain separate.

`session.create` has no handoff parameter. A new session is owned by the
creating connection, including a supervised-host connection. The handoff
validation hook is a no-op until P23.20, when `-32602` (S04-025) will reject
a create from any connection only if its ID names a session published or
materialized for a host.
The operation does not infer a working directory when none was supplied.
