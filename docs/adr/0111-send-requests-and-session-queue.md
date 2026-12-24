# ADR-0111: Send requests and the session queue

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

The send contracts and the in-memory queue need to be ready before exposing
the send RPCs. The live session already owns the turn driver and the event
core ([ADR-0098](0098-live-session-state-and-lifecycle.md)).

## Decision

- Validate send parameters before queue admission. Use closed, case-sensitive
  vocabularies and a field allowlist, including an owning-host check for
  `actor`. Reject duplicate members anywhere in the attachments array,
  then decode each attachment with the generated variant codec before
  retaining the original attachment JSON. Check that optional comparison
  sides (`base` and `head`) are objects; their contents remain opaque.
  Measure the compact UTF-8 serialization of `jsonSchema`, excluding
  surrounding whitespace and the enclosing response-format object.
  Keep the raw root assistant event in a send-and-wait result so the exact
  event can be returned. Add the contract definitions without method entries.
  The event compatibility check accepts appending a disjoint record reference
  without altering the existing branch positions.
- Keep both queue lanes in the live session. They share one increasing
  sequence. Prepending changes FIFO processing order, not the admission
  order used by clear-through. Taking a FIFO item reserves the drain until
  that item finishes. Independent internal pause reasons can block the next
  take without removing items. The immediate-lane pre-request take leaves
  memory and wait-for-next-turn entries in their original order.
- Stage each lane mutation under the session event writer. Apply it only
  after preparing and reserving the corresponding `pending_messages.modified`
  event. Snapshots take the session read gate, so they cannot see a partial
  change. Publish one empty ephemeral event for each nonempty change,
  including changes covering both lanes; no-op removals and internal drain
  bookkeeping do not change pending items.
- Represent a batch as one FIFO item, with the last message primary and the
  earlier messages preceding it. An empty batch remains a FIFO item. Store
  `turnRequestHeaders`, `turnResponseFormat`, `turnReasoningEffort`,
  `turnAgentMode`, `turnTraceparent`, `turnTracestate`, and `turnClientTurnId`
  on the batch item. These controls belong to that item's one turn, even
  for an empty batch, and do not carry over to the next item.
- Accept the same turn controls and validate them the same way for both
  send shapes. Treat explicit `mode: null` as omission (`enqueue`). The
  source vocabulary for single sends and batch messages is `user`, `system`,
  `autopilot`, `autopilot-objective`, `recovery`, `command-<id>`,
  `schedule-<n>`, `agent-<id>`, and `automation-<id>`.

## Consequences

The queue has no configured length limit and no persistence in this slice.
RPC registration, continuation execution, display and pause RPCs, plan-transition
discard, and durable acceptance remain with their respective slices. When the
queue is persisted, keep request headers and trace context in memory only, as
for single sends, and persist the other batch turn fields.
