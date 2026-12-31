# ADR-0207: Opaque JSON guardrail

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

[ADR-0026](0026-host-event-delivery.md) requires opaque payloads to keep their
original JSON under the protocol's 1,000-level envelope limit and to preserve
escaped lone surrogates. Two System.Text.Json patterns keep breaking that rule:

- `JsonDocument.Parse`, `JsonElement.Parse`, `JsonNode.Parse` and
  `Utf8JsonReader` default to a maximum depth of 64. Rewrites that reparse
  opaque JSON with default options reject valid deep payloads
  ([#352](https://github.com/intergalactive/galaxy/issues/352),
  [#386](https://github.com/intergalactive/galaxy/pull/386)).
- `JsonProperty.Name`, `JsonElement.GetString()` and the `WriteTo` methods
  unescape strings. They throw `InvalidOperationException` on an escaped lone
  surrogate, so re-serializing opaque JSON this way fails where
  `Utf8JsonWriter.WriteRawValue(..., skipInputValidation: true)` would copy
  the bytes ([#349](https://github.com/intergalactive/galaxy/issues/349)).

Review alone has not caught these patterns
([#391](https://github.com/intergalactive/galaxy/issues/391)).

## Decision

`OpaqueJsonGuardTests` scans every product assembly listed in
`registration-guard-products.txt` with an IL analyzer
(`test/Galaxy.Architecture.Tests/OpaqueJsonGuard.gs`). It reports two rules:

- **`DefaultParseDepth`** applies to every product type. It flags a call to
  `JsonDocument.Parse`/`ParseAsync`, `JsonElement.Parse`,
  `JsonNode.Parse`/`ParseAsync`, or the `Utf8JsonReader` and
  `JsonReaderState` constructors when the method body creates the
  `JsonDocumentOptions` or `JsonReaderOptions` argument with `initobj` and
  never calls `set_MaxDepth` on it. This covers omitted optional arguments,
  `default` values and object initializers without `MaxDepth`. Options that
  come from a field, parameter or call are trusted. A call whose input is a
  string literal is exempt because a literal cannot exceed the limit.
- **`DecodesOpaqueJson`** applies only to an opt-in list of types that copy
  opaque payloads (`OpaqueJsonGuard.ProductOpaqueOwners`). It flags
  `JsonProperty.Name`, `JsonProperty.WriteTo`, `JsonElement.GetString` and
  `JsonElement.WriteTo` in those types, including their lambdas, closures and
  async state machines. Add a type to the list when it starts rewriting opaque
  JSON. The test fails if a listed type no longer exists.

Every finding must match one entry in
`test/Galaxy.Architecture.Tests/opaque-json-suppressions.txt`. Each entry
has the form `<key> | <reason>`. The key is
`Rule|Assembly|Site|Callee#ordinal`. For a named method, the site is
`Owner|Method(signature):return`; an async state machine maps to its logical
method. For a lambda or closure, the site comes from
`ClosureSuppressionKeys.TryCreate`, the helper that
[ADR-0177](0177-stable-async-discipline-suppression-keys.md) uses: the
named root method, the creator path, and a fingerprint of the creator and
lambda bodies. It does not use the compiler type name, whose counter runs
across the whole assembly. A lambda without a unique creator path has no key
and cannot be suppressed. The ordinal counts calls to the same callee under
the same rule within one body. IL offsets are excluded. Unlike ADR-0177,
named-method keys do not fingerprint repeated call sites, so the ordinal can
shift when a call to the same callee is added earlier in the body.
The test reports unsuppressed findings, stale entries
(`StaleOpaqueJsonSuppression`), keys that match more than one finding
(`AmbiguousOpaqueJsonSuppression`), duplicate keys, missing reasons and
entries that are not sorted ordinally.

A reason states why the site is safe: for example, the input is JSON Galaxy
just wrote from scalars, a single string token, an embedded asset, a replay
fixture, or settings input outside ADR-0026. A known violation keeps a
`tracked by #<number>: <reason>` reason until it is fixed. The test rejects
placeholder reasons such as `TODO` or `#issue-N`. The original violations
and their follow-ups are tracked below:

| Issue | Finding |
|---|---|
| #708 | Fixed. External tool definitions, tool metadata (`ExternalToolRpc`, `ToolMetadata.FromRuntimeSurface`) and the response-format schema were re-serialized with `WriteTo`, which throws on escaped lone surrogates. They now copy the original bytes, and the suppressions are removed. |
| #709 | Fixed. Generated contract helpers (`ContractWire`, `EventDataTransform`) read opaque params and event data at the default depth of 64. They now parse at the wire nesting limit, and the suppressions are removed. |
| #710 | Fixed. `NamedProviderRows` and `ModelQueries` round-tripped client JSON through `JsonNode` at the default depth. They now copy opaque members as raw bytes at the wire limit, and the suppressions are removed. |
| #713 | Fixed. The tool phase (`SessionEventCore` tool-call rewrite and the `RuntimeTurnToolPhase` validator) parsed model tool-call arguments at the default depth. Both now parse at the wire nesting limit, and the suppressions are removed. |
| #781 | Fixed. Tool snapshots compare identical raw UTF-8 directly. `ToolSchemas` resolves local references by decoded UTF-16 code units, including lone surrogates, while preserving the original JSON tokens on the wire. |

The fixture
`test/Fixtures/Architecture/OpaqueJsonFixture` covers each flagged pattern
and the exempt forms.

The analyzer does not cover `JsonSerializer`, `JsonNode.ToJsonString`, or
decoding in types outside the opt-in list. It does not add a surrogate-safe
property-name helper.

## Consequences

- New default-depth parses anywhere in product code, and new decoding in
  opaque-payload types, fail the Architecture suite until they are fixed or
  reviewed.
- The producer walk is straight-line and conservative. It stops at branches
  and exception-handler entries, and it does not flag options it cannot
  trace. It can miss options created in another method.
- Lambda keys survive compiler renumbering of closure types, but an edit to
  the creator or lambda body changes the fingerprint and makes the entry
  stale. Call ordinals can change when a call to the same callee is added
  earlier in the same body.

## Regeneration

1. Build `Galaxy.Architecture.Tests` in Release.
2. Set `GALAXY_REGENERATE_OPAQUE_JSON_SUPPRESSIONS=1` and run
   `OpaqueJsonGuardTests.ProductAssembliesMatchReviewedSuppressions`.
3. Review `artifacts/opaque-json-suppressions.candidate.txt`. It keeps
   reasons for surviving keys, drops stale keys and leaves new keys with an
   empty reason. Fix genuine violations, give every remaining entry a reason,
   and copy the result over the suppression file.
