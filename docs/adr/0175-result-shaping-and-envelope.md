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
does not specify where to persist their source names.
[Decision #628](https://github.com/intergalactive/galaxy/issues/628) adopts the
names-only representation: an optional experimental string array,
`tool.execution_complete.result.toolReferences`. Writers store valid tool
names in emission order, including repeats, alongside the string
`result.content` fallback even on failure. They do not store full parts or
provider definitions.

The generated completion writer checks a non-null result against
`ToolExecutionCompleteWriterResult` in addition to the shared payload schema.
It requires string `content` and accepts only ordinary tool names in a
`toolReferences` array. An omitted or explicitly null result still means no
result. Readers use the shared schema and bind references as raw JSON so
malformed historical values cannot discard a completion.
Live normalization and replay ignore non-arrays and skip invalid entries
individually using the ordinary tool-name rules, not the current tool catalog.
Usable names replace text and binaries with ordered `tool_reference` parts.
If no usable names remain, the ordinary text, error, and binary fallback
applies. Replay does not rerun search.
