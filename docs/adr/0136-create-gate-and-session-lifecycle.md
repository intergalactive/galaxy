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
completing a successful create. Enqueue the response and that claim's
notifications as a batch on the same writer, then release the attachment
and run post-response work. Failed replies discard their claim's queue.
For overlapping claims on the same session and connection, the first
accepted response announces the ID; equivalent queued copies are discarded.

Discard transient events at the gate, except user input, the designated
startup survivors and streaming events when enabled. A newer ephemeral
settings or custom-agent snapshot removes the older one and takes its own
position in the queue. The session's creation option controls streaming
at the wire forwarder, including after the gate opens.

Publish `session.created` after successful activation and the host's
created hook. Publish one `session.updated` per forwarded durable record
using that record's timestamp. Send lifecycle notifications to open
authenticated connections regardless of attachment; queue them only when
that connection has a create gate for the same session generation.

## Consequences

The create reply does not wait for unrelated recipients to acquire
writers. Session-list consumers can debounce their own refreshes without
changing notification multiplicity. This decision does not introduce
permission-prompt bypasses, historical replay, or deletion notifications.
