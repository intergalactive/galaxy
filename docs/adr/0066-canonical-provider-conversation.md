# ADR-0066: Canonical provider conversation and replay boundaries

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

The turn loop needs one representation of conversation history regardless of
provider or wire. Some providers return signatures and hosted tool items that
cannot be reconstructed from visible text. Usage telemetry must distinguish a
reported zero from a count that the provider omitted.

## Decision

- Keep the vocabulary, canonical records, JSON codec, and converter-pair
  contract internal to Runtime Core. Route bindings choose the wire; the
  selection, behavior, and wire model ids do not substitute for each other.
  The converter contract does not add a registration seam.
- Use Chat Completions field names for canonical messages. The codec ignores
  unknown message keys, but preserves opaque provider blocks and hosted
  items. Segmented system blocks keep their original JSON, including
  metadata with escaped lone surrogates. Repair lone surrogates only when
  decoding the block's `content` as text. `sdk_tool_update` represents a
  mid-conversation tool-set change with canonical tool definitions in
  `additions` and tool names in `removals`, without `content`.
- Provider request-option rewrites copy untouched values verbatim and use
  the runtime JSON nesting limit when reparsing. Final serialization
  preserves opaque history and provider payloads while retaining numeric
  normalization for modeled options and tools.
- Record the wire provider and model alongside hosted tool `items` or
  `rawContentBlocks`. Drop the envelope on cross-provider replay; for a
  different model, omit Responses `program` and `program_output` items.
  Pass other payloads through unchanged. The canonical codec is not a wire
  serializer: converters strip runtime metadata and replay reasoning only
  to a compatible provider family.
- Coalesce adjacent assistant chunks by both call and provider id on
  non-Responses routes. Accumulate each compatible run in mutable buffers and
  build the merged message once. Append content, refusal fragments, and tool
  calls in order. A missing runtime field can take a value from a later
  chunk; two different present values stop the run. Participant names must
  match, including when both are absent. An ordered replay sequence prevents
  merging on either side. Keep signed reasoning on its original chunk, and
  never combine two signed payloads or two hosted envelopes.
- A reducer supplies which wire events count as tokens. The stream builder
  derives visible output classification and UTF-8 byte counts, holding
  split scalars separately per text channel and tool call. Stream completion
  repairs all pending surrogates without counting another token event. A
  message start repairs pending reply text before announcing the new message,
  without flushing other channels or tool calls. Count the first nonempty
  tool name emitted for each call. Normalize usage separately
  from provider-reported counts; omit any unreported field from the side
  object.

## Alternatives Considered

Provider-native conversation records would force the turn loop to understand
each wire. A fully untyped canonical body would allow provider-only keys to
become implicit dependencies. Typed records with opaque payloads retain the
provider data without making individual provider fields part of the common
contract.

## Consequences

Adding a wire requires converters and a reducer rather than a new conversation
format. Existing provider payloads remain intact across canonical
serialization. Converters apply the hosted replay filter and encode tool-set
updates where supported. Provider-specific token event mappings also stay
outside the canonical codec.

## Related decision

[intergalactive/galaxy#251](https://github.com/intergalactive/galaxy/issues/251)
records the tool-update and hosted envelope shapes, replay filtering, and
coalescing rules.
