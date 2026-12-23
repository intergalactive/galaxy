# ADR-0112: Session pending-request store

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

Agent-loop §9.1–§9.2 requires the tool phase to await a client answer without
special handling in the turn loop. A session must retain open requests for
listing and settle them once, even when answers race with abort or responder
loss.

## Decision

- Each live session owns one in-memory store. A kind registers its requested
  and completed events, answer method and answer validator. `external_tool`
  uses `external_tool.requested`, `external_tool.completed` and
  `session.tools.handlePendingToolCall`.
- `Open` allocates a UUID v4 and returns the request plan and one-shot response
  together. The caller publishes the requested event, then awaits the response,
  even if an answer arrived before it began waiting. The caller publishes the
  completion event from the response, which includes the original request ID.
  Listing takes a per-kind snapshot in insertion order. A linked list and an
  ID index allow constant-time removal and linear bulk cancellation.
- Request event construction copies non-reserved JSON members verbatim, even
  when a member name cannot be decoded. Store-generated IDs take precedence.
- Validation and answer normalization run outside the store lock. Under the lock, removal and completion
  are one settlement step shared by answers, cancellation and drain.
  Continuations are asynchronous. Invalid answers leave the request pending;
  an explicitly null external-tool result is normalized to an empty string
  before settlement so the tool sees a success with no output. An unknown or
  already-settled request maps to `{success:false}` under
  protocol §8.2, not a second completion.
- No request timer is started. Explicit responder and connection loss cancel
  only matching requests, including broadcast tools that depend on the owning
  connection. Abort drains the selected kind with `Session aborted`; session
  close drains the entire store before it waits for owned tasks. The descendant
  cancellation hook takes an owner session ID from the caller without resolving
  the session tree itself.
- Agent-loop §9.1 does not define when `reused` is true
  ([intergalactive/galaxy#374](https://github.com/intergalactive/galaxy/issues/374)).
  Every open gets a new ID: a caller cannot accidentally join another tool
  invocation's response channel.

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
