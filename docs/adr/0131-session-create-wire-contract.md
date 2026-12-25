# ADR-0131: Session create wire contract

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

The session kernel already reserves a new ID and adopts a matching live
session without re-emitting `session.start`. The wire method needs a stable
result, typed errors before construction, and a response before it delivers
the new session's events to its caller.

## Decision

Keep create validation in the shared construction entry point. Run the
initial permission, host, working-directory trust, ID and tool checks in
their existing order. Use structured invalid-params errors for malformed
options; leave ordinary failures to the request finalizer. An explicit
retry status list replaces the settings list, including when it is empty.
Duplicate external tool names are registration conflicts, not malformed
parameters.

Use `sessionDirectory` only when a local session has a state directory.
This path is not the working directory: the latter describes where the
session works and does not define a fixed repository root. Always return
`sessionConfiguration`, including the tool policy, every ambient-feature
switch and the effective session capabilities. Derive capabilities from
the opt-ins only when no explicit capability list was sent.

Stage the creator's attachment and callback flags against the unpublished
route before host preparation. Activate the route before invoking the
created hook within the construction transaction. Keep the existing
per-dispatch event gate: once the reply is enqueued, release the queued
events, starting with `session.start`. If construction or the created hook
fails, destroy the staged session and release its route and attachments.
If all pending create replies fail before any owner accepts a new route,
destroy it rather than retaining an unaccepted session.
A supervised connection can own a new session like any other non-extension
connection; create has no handoff parameter.

## Alternatives Considered

Returning the work directory would conflate the session's current location
with its persisted state. Releasing events at activation would let the
caller receive them before it learns the created ID.

## Consequences

The created hook is a seam for lifecycle notifications. Saved-history
admission, session filesystem writes and prompt customization behavior
remain with their respective owners. An adopted session keeps its existing
configuration and does not publish another start event. Validate the
incoming provider options before attaching, without applying them.
