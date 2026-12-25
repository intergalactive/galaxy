# ADR-0129: Prepare history on the outgoing request copy

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

Live and replayed conversations can contain incomplete tool phases and
provider-specific history. The destination model needs a valid request, but
its restrictions must not change what a later model or replay sees.

## Decision

- Prepare canonical history after selecting the destination and before token
  estimation and wire conversion. Read the session's immutable projection;
  never publish the repaired list as a new projection or persist it.
- Coalesce eligible assistant chunks before pairing, except on Responses.
  Reuse projection pair repair, then normalize direct call IDs and their
  paired results together. A synthetic interruption is request-only.
- Combine instructions for the Gemini Interactions slot. Anthropic places
  instructions after filtering and converting turns, including on retries.
  Keep signed reasoning only where its provenance permits replay. Gemini
  signatures require a matching `providerType` recorded in the original
  reasoning envelope. Missing or
  unrecognized provenance drops the envelope; a current provider with the
  same name does not establish its original type. Tool schema sanitizers
  touch schema nodes, not user-defined keys or literal values.
- Apply vision support independently of the 50-image fallback. Count across
  user and tool content in request order. Keep non-vision omission text
  separate from cap enforcement.

## Consequences

Rebuilding from the same history and destination gives the same prepared
history, without changing the event log. Wire-specific encodings, placement
retry, declared and Google image caps, and image processing remain outside
this step.
