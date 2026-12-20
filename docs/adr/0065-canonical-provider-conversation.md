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
  unknown message keys, but retains provider blocks and hosted items as opaque
  JSON, including fields Galaxy does not understand. The canonical codec is
  not a wire serializer: a converter must strip runtime metadata and may only
  replay reasoning to a compatible provider family.
- Coalesce adjacent assistant chunks by both call and provider id on
  non-Responses routes. Do not merge across a signed or ordered envelope, a
  hosted payload, or conflicting message metadata; the merged shape could not
  retain both boundaries without changing ownership or replay order.
- A reducer supplies which wire events count as tokens. The stream builder
  derives visible output classification and UTF-8 byte counts, tracking the
  first accepted tool delta per id for one stream. Normalize usage separately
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
