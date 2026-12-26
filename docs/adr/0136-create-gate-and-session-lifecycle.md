# ADR-0136: Create gate and session lifecycle notifications

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

A create response is the first message that tells its caller the session ID.
Startup events can reach the forwarder before that response. Independent
creates can run concurrently on the same connection, while session-list
clients need updates even if they are not attached to the session.

## Decision

Keep the outbound queue with the provisional attachment's dispatch claim.
Drain the recorded publication and delivery-selection prefix before
completing a successful create. Recheck delivery health and attachment
liveness under the routing lock before enqueuing the response and that
claim's notifications as a batch. Release the attachment and run
post-response work only after the writer accepts the batch. Failed replies
discard their claim's queue.
For overlapping claims on the same session and connection, the first
accepted response announces the ID; equivalent queued copies are discarded.

Discard transient events at the gate, except user input, the designated
startup survivors and streaming events when enabled. A newer ephemeral
settings or custom-agent snapshot removes the older one and takes its own
position in the queue. The session's creation option suppresses streaming
events before recording or publication, including host emissions and
emissions after the gate opens. A suppressed host emission returns a null
event ID because no event was recorded.

Stage `session.created` after successful activation and the host's created
hook, and stage one `session.updated` per forwarded durable record using
that record's timestamp. The first successful create reply accepted by its
writer commits the generation's staged notices. The creator receives them
after its reply in the same batch; other authenticated connections receive
them at commit, subject to their own gate for that generation. Rollback
discards uncommitted notices. A connection whose last claim fails still
receives committed notices as an observer if it stays open; request-local
events are discarded. After commit, forward updates through the final
delivery drain, gated only by a recipient's own outstanding create. The
notification encoder reads the published metadata snapshot without taking
the session state lock, so a concurrent event write cannot interrupt delivery.
The close transition marks an unaccepted generation for destruction under the
routing lock, regardless of who started teardown. A creation with no wire
dispatch has no reply to await and announces successful activation directly.

The create gate does not prepare a prompt. Each run records its durable
`system.message` after its primary `user.message` and before its first
`assistant.turn_start` (spec 03 §6.3). The prompt record still reaches the
forwarder with streaming disabled and produces a `session.updated`.

## Consequences

The create reply does not wait for unrelated recipients to acquire
writers. Session-list consumers can debounce their own refreshes without
changing notification multiplicity. This decision does not introduce
permission-prompt bypasses, historical replay, or deletion notifications.
