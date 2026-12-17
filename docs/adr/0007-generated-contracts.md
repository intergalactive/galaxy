# ADR-0007: Generated G# Contracts and Open Wire Unions

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

The schemata validated by [ADR-0006](0006-contract-schema-bundle-and-lint.md)
must drive both runtime admission and the SDK. New event and decision types
must survive an older client. Serializers must work with reflection disabled
and with full NativeAOT trimming.

## Decision

[`generate`](../../tools/Galaxy.SchemaGen/ContractGenerator.gs) emits six
standalone G# files in `Galaxy.Contracts`. The generator validates the same
inputs as `bundle`, orders methods and discriminator cases ordinally, and
preserves authored property order with `JsonPropertyOrder`. Output is UTF-8
without BOM, with LF and no timestamps. SG024 reports generation ambiguities
such as duplicate method keys across scopes or duplicate generated type names.
The [library build](../../src/Galaxy.Contracts/Galaxy.Contracts.gsproj) uses
the bundle's existing build-only host-tool reference to generate sources in
the per-build intermediate tree before `gsgen`. The generator is not a
runtime dependency.

Use `RpcJsonContext.Default` or `SessionEventsJsonContext.Default` and the
corresponding `JsonTypeInfo` for every operation. `gsgen` 0.6.85's fast path
can produce a `GS0155` nullable conversion error for converter-backed fields.
Both contexts therefore use generated metadata for reading **and** writing.
No reflection-based serializer fallback is needed.

- Ordinary partial DTOs inherit `Object.ToString` and have no debugger
  display; no fields, including `x-secret`, are formatted. This is not a
  reason to log serialized wire data, which still includes secrets.
- Integers use `int64` or `uint64`. Exact fields `costUsd` and
  `maxSessionCostUsd`, `x-type: decimal` and fields marked as money use
  `decimal`. `OptionalMoney` separates absent, explicit null and a decimal.
  Optional opaque or explicitly nullable values use `JsonElement` with
  `Undefined` omitted and `Null` emitted. The raw converter writes the original
  token, preserving number lexemes and unpaired surrogate escapes in opaque
  keys and values. Open enums are string wrappers with known string constants.
- Author session events as `oneOf` branches with `properties.type.const` and
  `properties.data`, or an `events` map keyed by type. Author a decision as
  `oneOf` objects with `properties.kind.const`. See the
  [fixture schemas](../../test/Fixtures/GeneratedContracts/schema/).
  A generated converter reads the ordinary envelope or raw decision before
  switching on the discriminator. Known variants use typed payloads and
  ignore undeclared members. Unknown variants retain the discriminator and
  clone the opaque `data` (events) or whole object (flat decisions).
- `ContractRouterTable.Lookup` excludes engine dispatch and records the
  declared scope, dotted implementation path, zero/one params arity, visibility
  and access. `ContractMetadataTable.Lookup` also covers engine methods.
  `ContractExperimentalFieldsTable.Lookup` lists experimental options and
  callbacks for `connect`, `session.create`, `session.resume` and `session.send`.
  Only the runtime enforces these policies. SDK access annotations are
  comments; internal server/session calls have separate internal proxies.
- `IContractRpcTransport` queues requests and notifications in call order.
  Session proxies copy parameters with the bound ID. Each pending request has
  a unique string ID and a scoped token registration sending `$/cancelRequest`.
  Handlers register by method and, for session callbacks, by session ID.

## Alternatives considered

The S2 probe (`a9b2ecb`) found that STJ `JsonPolymorphic` with
`IgnoreUnrecognizedTypeDiscriminators` silently drops an unknown `type`.
Mapping a property named `type` on the base instead causes a metadata conflict.
An ordinary envelope plus an explicit switch avoids both behaviors and
handles `type` last, without re-emitting unknown fields on known payloads.

## Consequences and verification

**`gsc` 0.6.85 does not enforce `ExperimentalAttribute` on calls.** With
Gsharp.NET.Sdk 0.6.85, .NET SDK 11.0.101 and warnings-as-errors, a direct
unsuppressed call to a method annotated `@Experimental("GALAXY0001")`
compiled with **0 warnings and 0 errors** and executed. Reflection on that
method returned `ExperimentalAttribute.DiagnosticId == "GALAXY0001"`.
Emit the metadata on experimental methods and registration wrappers, but do
not depend on a caller diagnostic or substitute it for runtime admission.

[`GenerationTests`](../../test/Galaxy.SchemaGen.Tests/GenerationTests.gs)
compare two CLI runs, compare proxy bytes after removing only the access
comment, and build the [executable probe](../../test/Fixtures/GeneratedContracts/Program.gs)
with unsuppressed calls. The probe verifies the metadata by reflection,
tests the wire and transport behaviors, and must produce identical output
under JIT and full-trim NativeAOT with no IL2xxx or IL3xxx diagnostics.
