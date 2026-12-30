# ADR-0034: Wire Request Cancellation and Callbacks

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

The protocol requires concurrent requests, serial inbound notifications, and
one writer per connection. Peer cancellation must not interrupt admission
or undo work that has committed. Replies to runtime-originated calls can
arrive as soon as the writer hands off a frame.

## Decision

- The framed connection registers an inbound ID before reading the next
  message. Requests run independently on the connection's owned task scope
  and hold their existing retained-byte leases. Strings and integers are
  separate ID domains; integer spellings compare by exact value without
  converting to floating point. Refusals echo the original wire token.
- The reader resolves a cancel notification to the specific request
  lifetime. The serial worker delivers the cancellation in notification
  order, so a delayed cancel cannot act on a later reuse of the ID.
  Cancellation callbacks do not run on the reader or the notification
  worker. Other notifications have no wire effect.
- Admission uses the connection lifetime, not the peer cancellation
  signal. Deferred cancellation is applied before entering the handler.
  Once the peer cancels a request, any `OperationCanceledException` the
  handler surfaces after its request token is cancelled ends with `-32800`
  and generic SX-004 (protocol §6.6). This does not depend on the exception's
  token identity: the pipeline cannot distinguish a linked child token
  from another token carried by the handler's exception. An unrelated
  admission cancellation exception is still a fault.
  A handler that has committed must return its normal result rather than
  rethrow cancellation. The pipeline does not replace a returned result
  with a cancellation error. Work staged after a successful response uses the
  connection lifetime, not the peer's request token.
- The connection issues callbacks through the same writer. It serializes
  issue order, then registers and enqueues under the close gate. Encoding,
  transport I/O and fallback code are outside the close gate. Reply,
  cancellation and close compete to remove the same entry. A writer
  refusal claims close if nothing else has, and settles pending calls
  without retrying. A fatal drain stops decoding and closes callback
  admission before arming the flush timer. New calls fail with `-32096`
  (`no live connection <n>`); pending calls settle immediately with `-32096`
  (`connection closed`). Previously decoded requests still use the normal
  writer.
  The five-second budget starts at the fault and includes timer registration,
  their reply enqueue, and the final error frame's flush. A successful response
  enqueue settles its dispatch's slot,
  even when multiple dispatches share an ID. Public handlers use
  `message.TryReply`; bare `TrySend` does not settle a slot. Dispatches that
  have not sent a tracked reply release the slot when they finish. The writer
  seals with the final error without waiting for post-response work. If the
  reply drain uses the whole budget, close and cancel remaining requests
  without starting a flush. Clean EOF
  settles callbacks before draining inbound requests because no callback
  reply can arrive after EOF.
- Outbound registration comes from the generated router. Session calls
  insert the authoritative `sessionId`; token-gated connections cannot
  issue before authentication. An error reply is cloned without rewriting
  its data. Each callback supplies its decoder (which reports invalid
  results with `JsonException`) and a fallback for remote errors, invalid
  results and bounded framing refusal. Close and cancellation remain
  distinct from callback failures.

## Interim precedence

If a request is both over the retained-byte budget and a duplicate, return
`-32600` after protocol-limit validation, even when only the bounded ID was
retained. Do not retain or dispatch its body. The protocol does not specify
which of the two refusals wins; see [issue 114](https://github.com/intergalactive/galaxy/issues/114).
[ADR-0024](0024-content-length-and-ndjson-framing.md) and
[issue 24](https://github.com/intergalactive/galaxy/issues/24) cover the
existing framing limits and bounded reply settlement.
