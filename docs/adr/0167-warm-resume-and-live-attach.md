# ADR-0167: Warm resume and live attach

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

Warm resume reconfigures an already-live session without hydrating its
transcript. Attach only renews a live subscription. Neither operation should
replace the session generation or infer a repository from the caller's
working directory (spec 02 §7.2, 04 §7.2.3 and §7.3, 28 §4).

## Decision

Resolve an exact public ID under the lifecycle writer and acquire the
exclusive dispatch barrier for warm resume. Keep the native ID, generation,
local directory, and existing workspace and primary-member context. Capture
the durable event count from the live writer, and reuse its registration.
Reapply supplied runtime options in place. A supplied allowlist adds a clause
to the shared session policy. Omission keeps the current clauses. Always
union exclusions; deny wins. Children and later resumes inherit the exact
conjunction, including clauses absent from the flat report (spec 02 §7.1–7.2,
04 §7.2, 08 §6.5). Test each discovered MCP tool against all clauses on its
own server identity and actual tool name, including server aliases.

Report only whole entries covered by every clause, supplied entries first.
Report a supplied entry as dropped only when the overlap is provably empty,
not when it lacks a flat spelling or a tool has yet to be discovered.
Clear temporary allow-all independently of the underlying permission mode
(spec 09 §8.1).

Gate the initiating connection at its existing delivery cursor, or at the
current recording cursor for a new attachment. Drain earlier publication and
forwarding before attempting to record `session.resume`. The gate holds both
session events and lifecycle notifications. When accepting, enqueue the
response, the gated prefix, and the prepared resume event (unless disabled)
in one batch. Commit the settings and ownership, and record and publish the
accepted event before releasing the dispatch writer (spec 03 §6.2, §10.3).
Peers receive the live event, not a second replay. A rejected resume adds no
event to the transcript and does not promote the staged owner. If the gate
overflows, detach only the initiating subscriber and require it to reattach
and resync.

External tool changes replace only the caller's registration. Compose the
registrations of attached connections under the shared tool policy. Retry
and host streaming overrides update the run configuration; an extension's
streaming flag only changes its delivery interest.

Resume and attach treat a create generation as live only after its create
reply is accepted. A pending create resolves as not found, and neither
operation can commit that generation (spec 04 §7.2.1 and §7.3).
Attach looks up only the live registry; a missing ID returns `not_found`.
Attach serializes with resume for the same session ID.
Refreshing an existing attachment keeps its single owning reference and
starts delivery from the new cursor. Attach does not apply settings, append a
resume record, or invoke filesystem seams.

## Consequences

Until durable resume is available, the event baseline counts durable records
in the live writer, not bytes or records read from disk. On warm resume,
the current working directory (including an equivalent normalized path) is
accepted. A differing override is rejected until the runtime can recompute
the workspace's primary member and reconcile its dependent context as one
operation (spec 28 §4). A model can be selected from the live provider
registry; provider bindings are rejected rather than reporting credential
rotation that the runtime cannot apply. Elevated permission modes require
approval by the active permission host; without that support an explicit
elevation returns a manual result.
Pending-work flags are validated without continuing old work.
