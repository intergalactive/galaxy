# ADR-0073: Live Event Emission and Message Completion

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Ordered recording and publication need a single place to validate events,
retain safe payloads, and correlate request completion with session events.

## Decision

- Under the session write lock, prepare and validate the trigger and any
  receipt before admitting either. Reject duplicate members in known
  payloads before preprocessing, and require supplied live timestamps
  to use UTC with exactly three fractional digits. Redaction changes
  string values only.
  Reject the batch if a key or non-string scalar contains a registered
  secret, and validate the retained payload again before recording it.
  Root session idle has a durable settle receipt immediately after it.
  An explicit null `aborted` value is omitted from the receipt.
  Derive parents from the last public durable event and reject
  conflicting explicit parents. Retries of retained IDs must agree with the
  original parent if one is supplied. Keep durable IDs for the lifetime of
  the core. Ephemeral deduplication ends when the record has both left the
  ring and finished publication.
- Keep user-message control fields in internal record metadata, separate
  from subscriber snapshots. Root start and resume drop caller-supplied
  selection and ownership fields when authoritative state is unavailable;
  root model changes are rejected until that state exists. Live session
  state belongs to P03.13, with model selection resolved by P03.37;
  warm-resume adoption is P03.104 and model switching is P08.18. Leave child
  model payloads alone. Remember the last delivered root steering message ID.
- Broadcast and resolve waiters in recording order. Synchronous projection
  effects run under the session lock before the post-record receipt.
  Release one publication ticket for the batch after unlocking. Follow-ups
  run in order after the batch is published, and detached host handlers
  still run one at a time.
- Send admission (P03.55) registers the accepted ID before exposing work to
  the queue. A root `user.message` also establishes tracking for producers
  that emit directly. Request completion needs root start evidence followed
  by non-autopilot session idle, or a directly correlated autopilot stop.
  A correlated error fails only its request, even before start evidence;
  an uncorrelated error fails all pending requests in that session. Waiters
  attach to the same state before or after completion. Check cancellation
  before looking up that state; cancelling a wait does not cancel the
  request. Retain the newest 128 completions per session, evicting the
  oldest first. Unknown or evicted IDs cannot be waited on.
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
emission site calls for another override. The durable identity index grows
with the durable log, but neither completed requests nor ephemeral IDs
accumulate without bound.
The informational payload did not list request correlation; the optional
field keeps the notice usable without changing completion behavior.
