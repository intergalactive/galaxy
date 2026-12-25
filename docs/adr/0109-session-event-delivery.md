# ADR-0109: Session event delivery to connections

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

Recording and publication are ordered for each live registry generation
([ADR-0068](0068-session-event-recording-and-publication.md),
[ADR-0098](0098-live-session-state-and-lifecycle.md)). Connection delivery
must preserve that order without waiting for client reads. Protocol §10.3
allows a sequence ledger while there is only one delivery path.

## Decision

- Register one engine observer on the recorded publisher shared by its
  session routes. Check the registry generation before accepting work.
  Each generation has one ordered delivery worker and a FIFO for each
  attachment that cannot accept hand-off yet. Neither a blocked attachment nor
  its response gate holds back a ready attachment. There is no replay on this path.
- Use the attachment as the subscription and seed its sequence ledger at
  the recording boundary. At hand-off, require the same attachment and an
  authenticated connection if token-gated. A provisional attachment holds
  its request's dispatch token. The response is enqueued before that gate
  opens; rejecting the response discards the provisional subscription.
- Externalize the envelope before dispatching callback hooks and selecting
  recipients. Route external-tool requests through the owning attachment;
  an extension owner gets the event exclusively. Main-agent deltas require
  streaming on extensions, and child deltas require the subscription's
  child-streaming opt-in (default on). Encode JSON once and give each
  recipient its own bytes. Transport framing remains the writer's job.
  Resolve binary references from the carrier's immutable recording-time
  asset map. Preserve inline fallback bytes when a reference is unavailable
  and fill in missing MIME types from the referenced asset.
- A bounded host has 120 seconds from recorded publication to hand-off,
  including time behind earlier events for the same attachment and at a
  provisional gate. Missing writer readiness does not advance the ledger.
  A withdrawal clears its pending hand-offs only if they have not expired
  at the point of withdrawal under the routing lock. Keep the withdrawal time
  and publication range until recipient selection has evaluated that range.
  Release the routing lock between batches of at most 32 hand-offs, both in
  initial fan-out and backlog drain. Use the oldest outstanding deadline at
  every writer enqueue. An expired event closes its generation and
  prevents further delivery. A slow sink after
  hand-off does not use this budget. Use a five-second forwarding drain
  before route removal, then fence the old worker. The same drain can
  wait for the in-flight prefix without sealing delivery before replay.
- Retain at most 4,096 pending hand-offs and 64 MiB of encoded bodies per
  session, charging a shared body once until its last hand-off is resolved.
  Pending recipients are weakly referenced and collection withdraws their
  hand-offs. Overflow closes the session rather than skipping a pending event.
- Expand skill invocation references only from matching earlier durable
  content, and log a failed expansion. Keep both skill context forms
  internal under Session Events §5.11 and §11.2, despite the broader wording
  in Protocol §10.2 ([intergalactive/galaxy#368](https://github.com/intergalactive/galaxy/issues/368)).

## Alternatives Considered

A single worker that waits at every writer would couple independent
sessions. Encoding separately on each connection wastes work and makes the
wire envelope harder to keep consistent. Waiting for transport flush would
make turn progress depend on client reads.

## Consequences

The public schema includes `session.event`. Other notifications and
additional delivery paths retain their existing owners. Multi-path
deduplication, gap recovery and resync remain separate work.

## Update — 2026-12-24

[#380](https://github.com/intergalactive/galaxy/issues/380) applies the
same 4,096-entry and 64 MiB budgets before selection rather than giving
recorded publications a separate allowance. Every publication reserves
one entry and the raw UTF-8 bytes of its recorded JSON data, type, agent ID,
and private `user.message` control values, even if it is later filtered out.
Compute the byte charge before taking the routing lock. Recheck eligibility
under the routing lock after encoding. Replace the byte charge with the
encoded body size just before the first eligible recipient's hand-off attempt.
If no recipient remains eligible, release the raw reservation. Count each pending
hand-off, and keep at least one entry and one body charge until fan-out
finishes. Both pools share one budget during the transition: if
externalization grows the body beyond the remaining allowance, fail before
handing it to any recipient, even a ready one. Equality fits for both limits.
On raw admission, encoded-byte, pending-entry, or withdrawal-ledger overflow,
latch the generation's delivery failure under the routing lock and schedule
one close independently of the selection worker. An expired deadline is
also latched as soon as the runtime confirms it under the routing lock.
Publication does not wait for selection or close. A generation-local gate
serializes fencing with the commit of both the idle and settlement records.
The event writer does not take the routing lock for this commit. Message
completion and listener callbacks run outside the gate after storing the
pair. Publish one recording watermark so an attachment cannot seed its
ledger between the two ordinals. If the fence wins, neither record is
stored, even if close has not started. This is a delivery failure under
Protocol §10.3, not a resync under §10.7.
