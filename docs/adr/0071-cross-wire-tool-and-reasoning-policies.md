# ADR-0071: Cross-wire tool and reasoning policies

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

[ADR-0066](0066-canonical-provider-conversation.md) defines a shared conversation
representation. Provider wires differ in what they accept for tool definitions,
call IDs, and reasoning. Retries also need to preserve request bytes, and an
output limit must never cause a tool to run with partial input.

## Decision

- Model function calls and free-form custom calls separately. Keep the optional
  program caller and tool-definition metadata in the canonical records. Chat
  omits deferred definitions and runtime markers. Responses groups definitions
  into namespaces and enables client search when exposing deferred tools.
  Anthropic flattens definitions, wraps custom input as one required string, and
  carries cache markers only on non-deferred definitions.
- Remap direct calls on the outgoing copy. Use `functions.<name>:<index>` or
  `<name>:<index>` when requested; otherwise keep safe IDs where possible and
  generate provider-appropriate IDs for the rest. Reserve program-owned IDs.
  Match standalone results only to direct calls, in encounter order for each
  original ID.
- Strip provider-unsupported schema keywords only at schema nodes. Preserve
  property names, literal examples inside values such as `const`, and local
  definitions and references. Reject a definition locally if a fragment-only
  `$ref` has no target after sanitization rather than weakening the schema
  to make it sendable. References to other documents are not resolved here.
  Traverse `contentSchema`; reject `$dynamicRef` and `$dynamicAnchor` locally.
  Sending a sanitized schema does not establish what input a tool will accept.
- Select native reasoning from the original message only when its envelope
  matches the destination. Coalescing cannot move signed or ordered reasoning
  back from a later message. Untagged opaque reasoning is not a native envelope.
- Distinguish repaired input, a precomputed failure result, and an unusable
  incomplete response. The reducer reports truncation before repair. Responses
  and Interactions reject unfinished calls; Anthropic produces a failure result.
  Re-serialize whole request-body numbers exactly without binary floating-point
  conversion. Preserve property order so re-serialization is byte-identical.

## Conservative defaults for underspecified behavior

Tracked in [intergalactive/galaxy#271](https://github.com/intergalactive/galaxy/issues/271).

- Google and Google Vertex cannot exchange thought signatures unless
  cross-acceptance is established.
- Ambiguous duplicate call IDs are matched first-in, first-out. Unmatched
  result IDs stay reserved for history repair. Standard IDs use at most 64
  ASCII letters, digits, underscores, or hyphens; indexed IDs replace other
  characters in the name and allow 40 characters including the prefix and index.
- The provider keyword lists are explicit and deliberately bounded, not full
  schema validators. For conflicting descriptions of the same namespace,
  Responses keeps the first emitted definition's description.
- Repair closes open containers and permits trailing commas but never invents
  values, finishes strings, or discards fields. Undecodable property names and
  string values fail on both paths. SX-013 includes the original JSON and the
  parser diagnostic; for a non-object JSON value the diagnostic is
  `Expected a JSON object`. Large whole numbers use an integer significand with
  exponent notation to bound expansion.

## Decision update — 2026-12-23 (UTC)

[The owner decision](https://github.com/intergalactive/galaxy/issues/271)
confirms the defaults above, with these clarifications:

- Google and Google Vertex **never** exchange thought signatures, even if a
  provider would accept them. Whether the Gemini API accepts a replay after
  Galaxy drops thought steps is a separate question ([#339](https://github.com/intergalactive/galaxy/issues/339)).
- The ID limits and first-in, first-out pairing apply to outgoing direct calls.
  Remapping leaves orphan results unchanged; history repair drops them.
- The sanitizers use explicit provider allow-lists. They remove unlisted
  keywords only at schema nodes. This replaces the earlier rejection of
  `$dynamicRef` and `$dynamicAnchor` with omission. Names in schema maps and
  literal values such as `const` and `examples` are not filtered. A dangling
  local `$ref` still fails. Opaque schema strings and object keys are copied
  without decoding, including during request serialization.
  Responses uses the first explicit description among emitted definitions.
  A skipped deferred definition cannot supply a description. The default
  applies only when none of the emitted definitions supplies one.
- Repair makes only the two allowed text edits: close open objects and
  arrays, and remove trailing commas. An unclosed object can be closed;
  an unterminated string cannot. SX-013 keeps the original text and
  diagnostic, including when a repair candidate fails decoding. For `[1,2]`,
  the diagnostic is exactly `Expected a JSON object`.
- Keep numeric text unless a fraction or exponent represents a whole value.
  Write that value as plain digits through 1,024 trailing zeros, then use an
  integer significand and exponent. No binary floating-point conversion is
  involved: `32768.0` becomes `32768`, `1.5e3` becomes `1500`, and `1.5e2000`
  becomes `15e1999`; `0.1` and `12345678901234567890` remain unchanged.

## Consequences

Provider converters can share these policies without changing stored history.
Component coverage lives in `ToolWirePolicyTests` and
`CanonicalConversationTests`; wire scenarios require the concrete request and
stream adapters. Gemini schema handling and family-switch invalidation are
separate work.
