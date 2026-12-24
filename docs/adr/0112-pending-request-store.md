# ADR-0112: Session pending-request store

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

The tool phase must await a client answer without special handling in the turn
loop. A session must retain open requests for listing and settle them once,
even when answers race with abort or responder loss.

## Decision

- Each live session owns one in-memory store. A kind registers its requested
  and completed events, answer method and answer validator. `external_tool`
  uses `external_tool.requested`, `external_tool.completed` and
  `session.tools.handlePendingToolCall`.
- Every `Open` allocates a fresh UUID v4 and returns the plan
  `{requestId, event: {type, data}}` with a one-shot response. The caller
  publishes the requested event exactly once through the route and attaches exactly one waiter,
  even if an answer arrived before it began waiting. The caller publishes the
  completion event from the response, which includes the original request ID.
  Listing takes a per-kind snapshot in insertion order. A linked list and an
  ID index allow constant-time removal and linear bulk cancellation.
- Request event construction copies non-reserved JSON members verbatim, even
  when a member name cannot be decoded. Store-generated IDs take precedence.
  Live projection preserves those raw members and strips only top-level fields
  whose names start with `__galaxy`, even when the suffix cannot be decoded.
  Event redaction checks opaque names and redacts their values before projection.
  If publication fails, the route cancels only that request by kind and ID
  and propagates the publication failure.
- Validation and answer normalization run outside the store lock. Removal
  under the lock decides settlement. Answers, cancellation, and drain notify
  waiters only after releasing the lock and removing all matching entries.
  Continuations are asynchronous. Unrelated, undecodable JSON member names
  do not prevent an otherwise valid answer from settling or its result from
  normalizing. The store preserves the raw answer except for an explicitly null
  external-tool result, which it normalizes to an empty string so the tool sees
  a success with no output. Invalid answers leave the request pending. An unknown or
  already-settled request maps to `{success:false}`, not a second completion.
- No request timer is started. Explicit responder and connection loss cancel
  only matching requests, including broadcast tools that depend on the owning
  connection. Abort drains the selected kind with `Session aborted`; session
  close seals and detaches the store. Bulk cancellation schedules each
  notification independently. The tracked teardown waits for those notifications
  before joining owned tasks and retiring the route, even if the caller's close
  budget expires first. The descendant cancellation hook takes an owner session
  ID from the caller without resolving the session tree itself.
- A retry or re-request after resume is a new open, even for the same tool
  call. It has a new ID, requested event, and waiter. An answer naming the
  older ID cannot settle the new request
  ([intergalactive/galaxy#374](https://github.com/intergalactive/galaxy/issues/374)).

## Alternatives considered

An expiring registry would interrupt unattended prompts. Retaining settled
entries would make duplicate answers distinguishable from unknown IDs, which
the external tool protocol does not require.

## Consequences

The store does not publish or route events; ingress authorization, delivery,
and RPC response projection remain the caller's responsibility. The store
provides the cancellation operations for later lifecycle callers without adding
other kinds, ownerless expiry, or resume reconstruction. A lifecycle caller
must stop admitting new work for a lost responder or aborted turn before
cancelling its currently open requests.
