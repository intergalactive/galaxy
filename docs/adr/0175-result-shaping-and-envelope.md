# ADR-0175: Shape tool results before finalization

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

Spec 08 §7.7 separates backend output from the execution envelope. Spec 18
§6.4 gives tool-search results structured model content; spec 03 §5.3
defines a live intent signal for a host-supplied tool.

## Decision

- The per-call invoker wraps the backend's result with the effective call
  and the backend's elapsed time. Committed file edits and usage are envelope
  facts, not fields on the model result. Precomputed and denied calls retain
  zero duration. Cancellation discards an in-flight completion even when a
  backend returns after the cancellation was signaled.
- Program children get the raw result and bypass model-output processing.
  Ordinary results have a separate shaping path for P03.102 to process
  output and attribute spill files. No spill is performed here.
- Valid names in `toolReferences` replace the model text with ordered
  `tool_reference` parts. With no valid names, the existing text and binary
  projection is unchanged. Replay keeps model text separate from client detail.
- A claimed external `report_intent` with a string `intent` publishes one
  always-ephemeral event before dispatch. An empty string clears the intent.
  Missing and non-string values do not publish an event or add argument
  validation; the external handler still owns validation. An unregistered
  name is an unknown tool. The external round trip remains P03.89.
- Exercise the outcome rows of 08 §14 through replay. Outcomes owned by
  later backends or the sequencer use recorded inputs; replay does not run
  those effects or synthesize a verifier message.

## Replay representation

Spec 18 §6.4 specifies tool-reference parts, but spec 03's completion result
does not specify where to persist their source names. Store them in an
optional `tool.execution_complete.result.toolReferences` list alongside
`content`. The event reader accepts this optional field as raw JSON so a
malformed field cannot discard the completion. Replay ignores non-array
values and entries that fail the runtime's tool-name rules; usable names
retain their original order. The
durable `result.content` remains a string and supplies the fallback when no
usable references remain.
The durable representation remains open in
[issue #628](https://github.com/intergalactive/galaxy/issues/628).
