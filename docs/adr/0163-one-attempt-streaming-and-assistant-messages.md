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
  inside a replayed signed assistant block.
- Pull normalized streaming chunks through an async enumerable. The client
  streaming option controls event publication, not the provider transport.
  Byte progress belongs to the run and message and reasoning identities
  belong to the attempt.
- Publish usage, including available partial usage on interrupted responses,
  before durable assistant messages. Keep signed replay envelopes and
  malformed-call metadata aligned with the original call positions. Store
  the response's output-token count only on its last assistant message.
  Terminal replies and ready tool calls are the only completion handoffs;
  durable messages precede any tool handoff.

## Later

Remaining response classification, hosted tool progress, model routing events,
and interruption events are outside this decision.
