# ADR-0073: Live Event Emission and Message Completion

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Ordered recording and publication need a single place to validate events,
retain safe payloads, and correlate request completion with session events.

## Decision

- Validate the envelope and prepare the trigger and any receipt before
  admitting either. Under the session write lock, refresh modified time,
  stamp the payload, and record the redacted copies in sequence order. A
  root session idle has a durable settle receipt immediately after it.
  Public durable events advance the default parent; internal and ephemeral
  events do not. Keep event identities for the lifetime of the core so a
  duplicate cannot trigger effects or publication after ring eviction.
- Keep user-message control fields in internal record metadata, separate
  from subscriber snapshots. Read root model selection and ownership from
  session state when available; leave child model payloads alone. Remember
  the last delivered root steering message ID; queue accounting belongs to
  the loop.
- Broadcast and resolve waiters in recording order. Synchronous projection
  effects run under the session lock before the post-record receipt.
  Release one publication ticket for the batch after unlocking. Follow-ups
  run in order after the batch is published, and detached host handlers
  still run one at a time.
- Request completion needs root start evidence followed by non-autopilot session idle,
  or a directly correlated autopilot stop. A correlated error fails only
  its request, even before start evidence; an uncorrelated error fails all
  pending requests in that session.
- Keep notice categories open. Reasoning, cancellation, policy blocks, and
  explicit persistence notices are ephemeral. Terminal errors are durable.
  Informational events accept the same optional request ID as warnings and
  errors, but never start or complete a waiter.

## Alternatives Considered

Publishing a receipt as a second emission allows another emitter to
interleave. Redacting only at publication would expose the original
payload to record-time listeners and later readers.

## Consequences

The contract does not enumerate which other transient error notices should
be ephemeral. Only the explicitly identified persistence errors are
ephemeral here; other error categories remain durable until a defined
emission site calls for another override. The identity index grows with the
number of distinct events, but ephemeral payload retention remains bounded.
The informational payload did not list request correlation; the optional
field keeps the notice usable without changing completion behavior.
