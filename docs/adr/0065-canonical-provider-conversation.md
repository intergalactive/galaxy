# ADR-0065: Canonical provider conversation and replay boundaries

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
  unknown message keys, but retains SDK tool updates, provider blocks, and
  hosted items as opaque JSON, including fields Galaxy does not understand.
  The canonical codec is not a wire serializer: a converter must strip
  runtime metadata and may only replay reasoning to a compatible provider
  family.
- Coalesce adjacent assistant chunks by both call and provider id on
  non-Responses routes. Accumulate each compatible run in mutable buffers and
  build the merged message once. Do not merge across a signed or ordered
  envelope, a hosted payload, or differing per-message metadata, including a
  field present on only one chunk. Merging would change attribution or replay
  order.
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
serialization. Hosted replay, SDK tool-update payload conversion, and
provider-specific token event mappings belong to the converter work, not the
canonical codec.

## Open items

[intergalactive/galaxy#251](https://github.com/intergalactive/galaxy/issues/251)
tracks the opaque tool-update and hosted-item shapes and the coalescing rules
for differing metadata.
