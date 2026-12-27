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

Record one durable `session.resume`, unless disabled. Drain the publication
and forwarding prefix, then place that exact record in the initiating
response's notification batch (spec 03 §6.2). Other subscribers get the live
record. For an already-subscribed initiator the batched notification is its
live copy, not a second delivery. No older session events are replayed.

Attach looks up only the live registry; a missing ID returns `not_found`.
Refreshing an existing attachment keeps its single owning reference and
starts delivery from the new cursor. Attach does not apply settings, append a
resume record, or invoke filesystem seams.

## Consequences

Until durable resume is available, the event baseline counts durable records
in the live writer, not bytes or records read from disk. On warm resume,
working-directory overrides do not replace the live workspace context;
manifest reconciliation belongs to workspace resolution. A model can be
selected from the live provider registry; supplied provider rows are
validated, but do not replace that registry or the credentials of in-flight
work. Elevated permission modes require approval by the active permission
host; without that support an explicit elevation returns a manual result.
Pending-work flags are validated without continuing old work.
