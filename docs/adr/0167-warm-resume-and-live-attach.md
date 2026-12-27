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
Reapply supplied runtime options in place; intersect tool policy at the
session, not the connection. Clear temporary allow-all independently of the
underlying permission mode (spec 09 §8.1).

Gate the initiating connection at its existing delivery cursor, or at the
current recording cursor for a new attachment. Record one durable
`session.resume`, unless disabled, and drain publication and forwarding into
the gate. If either drain times out, reject the resume without committing its
settings or attachment. Enqueue the response and gated events in order,
commit the staged settings and attachment, and open delivery before
releasing the dispatch writer (spec 03 §6.2). Other subscribers get the live
record. No record at or before a new attachment's cursor is replayed.
If delivery fails after the event was recorded, the existing transcript
keeps that record and peers may already have seen it. The rejected caller
does not replay it, and the staged settings and attachment are discarded.

External tool changes replace only the caller's registration. Compose the
registrations of attached connections under the shared tool policy. Retry
and host streaming overrides update the run configuration; an extension's
streaming flag only changes its delivery interest.

Attach looks up only the live registry; a missing ID returns `not_found`.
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
