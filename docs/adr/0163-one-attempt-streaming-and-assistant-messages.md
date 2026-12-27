# ADR-0163: One attempt: streaming and assistant messages

- **Status:** Accepted
- **Date:** 2026-12-27

## Decision

- Run the ordered pre-request stages for each attempt, then prepare canonical
  history and build the wire request. The stage slots are `0a`, `0b`, `0c`,
  `1`–`7`, `7a`, and `8`. Processors that have not been implemented are no-ops.
- Use the existing forced-choice preflight before dropping an unforced choice
  for an empty tool set. Publish a tool-set change before dispatch. Parallel
  tool-call control is a provider hint, not an execution limit.
- Bound Messages cache markers to four. Prioritize the final tool, system
  boundaries and the latest eligible conversation block; never add a marker
  inside a replayed signed assistant block. Resolve one TTL per request;
  an explicit one-hour marker selects the one-hour TTL for all markers.
- Pull normalized streaming chunks through an async enumerable. The client
  streaming option controls event publication, not the provider transport.
  Byte progress belongs to the run and message and reasoning identities
  belong to the attempt. Redact registered values across fragments of each
  live channel. Displayed progress stays on the visible text channel. The
  live writers populate canonical fields; legacy empty payloads remain
  accepted for these existing event types.
- Publish usage, including available partial usage on interrupted responses,
  before durable assistant messages. Keep signed replay envelopes and
  malformed-call metadata aligned with the original call positions. Validate
  structured arguments against the offered schema before handoff. Rejoin a
  signed provider call's chunks on the wire before pairing its tool results,
  without merging the durable events. Store
  the response's output-token count only on its last assistant message.
  Terminal replies and ready tool calls are the only completion handoffs;
  durable messages precede any tool handoff and are not admitted after main
  cancellation.

## Later

Remaining response classification, hosted tool progress, model routing events,
and interruption events are outside this decision.
