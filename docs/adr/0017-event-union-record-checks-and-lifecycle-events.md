# ADR-0017: Event Union, NativeAOT Record Checks, and Lifecycle/Diagnostic Events

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

[ADR-0007](0007-generated-contracts.md) established generated G# contracts and an
open `SessionEvent` union, and [ADR-0014](0014-event-envelope-persistence-and-stability.md)
established the writer/reader envelope, persistence pins, and stability lint.
Before payload owners add subsystem events, the shared lifecycle and diagnostic
event leaves must be authored with concrete persisted shapes, and both log
readers and runtime writers need reflection-free, NativeAOT-safe payload
validation, required-field construction guarantees, and raw `JsonNode` transform
access alongside typed views.

## Decision

### 1. Authored lifecycle and diagnostic event leaves

Author the ten shared lifecycle and diagnostic leaves in
[`schema/session-events.schema.json`](../../schema/session-events.schema.json)
as a named `SessionEvent` union with `oneOf` references to named record
variants. Each variant references its named payload. The historical
`SessionEventEnvelope` and canonical `SessionEventWriterEnvelope` remain
separate and unchanged:

| Event | Persistence | Stability | Notes |
| --- | --- | --- | --- |
| `session.start` | Durable (`D`) | `stable` | Requires `sessionId`, `version`, `producer`, `galaxyVersion`, `startTime`; carries `WorkingDirectoryContext` and nullable `contextTier`. |
| `session.resume` | Durable (`D`) | `stable` | Requires `resumeTime`, `eventCount`; shares selection and `WorkingDirectoryContext` shapes with `session.start`. |
| `session.shutdown` | Durable (`D`) | `stable` | Requires `shutdownType`, `totalApiDurationMs`, `sessionStartTime`, `codeChanges`, `modelMetrics`; carries `AgentMetric`, `AccountingSnapshot`, `providerModelMetrics`, `usageAccountingWatermarks`, `toolUsageRequestIds`. |
| `session.idle` | Always-ephemeral (`A`) | `stable` | Pinned via `required: ["ephemeral"]` and `ephemeral: { "const": true }`. |
| `session.run_settled` | Durable (`D`) | `experimental` | Durable twin of `session.idle` with optional `aborted`, `mode`, `cut`. |
| `session.holder_registered` | Durable (`D`) | `experimental` | Requires `runtimeInstanceId`, `shared`. |
| `assistant.idle` | Always-ephemeral (`A`) | `stable` | Pinned via `required: ["ephemeral"]` and `ephemeral: { "const": true }`. |
| `session.error` | Durable with overrides (`D*`) | `stable` | Requires `errorType`, `message`; narrows diagnostic fields `stack`, `statusCode`, `providerCallId`, `url` with `x-stability: "experimental"`. |
| `session.warning` | Durable with overrides (`D*`) | `stable` | Requires `warningType`, `message`; optional `originatingMessageId`, `url`, `remediation`. |
| `session.info` | Durable with overrides (`D*`) | `stable` | Requires `infoType`, `message`; optional `url`, `tip`, `responsesReasoning`. |

`SessionErrorType`, `SessionWarningType`, `SessionInfoType`, and
`SessionRemediation` are generated from `x-extensible-enum` definitions whose
canonical value sets are transcribed in
[`tools/Galaxy.SchemaGen/Data/diagnostic-event-enums.json`](../../tools/Galaxy.SchemaGen/Data/diagnostic-event-enums.json)
(including all cross-subsystem `warningType` and `infoType` values) and verified
for exact equality by tests while accepting unknown wire strings verbatim.

### 2. `SessionEvent` union, raw `data`, and `JsonNode` transforms

Extend [`UnionEmitter`](../../tools/Galaxy.SchemaGen/UnionEmitter.gs) and
[`ContractSupport`](../../tools/Galaxy.SchemaGen/Templates/ContractSupport.gs)
(refining [ADR-0007](0007-generated-contracts.md)'s event union serializer) so
every `SessionEvent` carries `RawData` (`JsonElement`) alongside its typed
`Data` view, and `UnknownSessionEvent` additionally preserves the raw
whole-record `RawElement` (`JsonElement`):

- Deserialized and transformed known variants serialize `RawData` verbatim,
  preserving unmodeled fields, key order, and original number/escape tokens
  while still stripping private top-level envelope fields. Programmatically
  constructed known variants without a pre-existing `RawData` serialize from
  their typed `Data`.
- `UnknownSessionEvent` writes `RawElement` verbatim when present unless the
  record contains reserved or private top-level fields, which are excluded
  from external serialization. Other members keep their order and original
  tokens. When a `JsonNode`
  transform edits an unknown event's `data`, `ContractWire.ReplacePropertyRaw`
  replaces only `"data"` in place on the top-level JSON object.
- Expose reflection-free `JsonNode` transform helpers on `SessionEvent`
  (`ToDataNode`, `WithDataNode`, `TransformData`, `TransformDataObject`,
  `WithRawData`). Typed deserialization and payload validation can retry with
  lone UTF-16 surrogate escapes replaced by `\ufffd`. The editable node view
  uses replacement characters for string values and leaves undecodable
  member names opaque. Transforms apply changes to the original tokens:
  untouched members keep their wire spelling, and opaque members follow
  their original object even when it moves. Replacing an object does not
  inherit its opaque members. `WithDataNode` explicitly replaces the entire
  payload. Edits, builder rebuilds, and parent repairs retain the original
  envelope's admission identity (not its UUID), so the admitting writer can
  resolve the occurrence. Before applying persistence rules, the writer
  rejects changes to the admitted type, ID, agent ID, timestamp, or ephemeral
  flag. Payload edits and parent repair remain allowed; the writer rechecks
  the object and payload before persisting either originals or copies.

### 3. NativeAOT-safe per-type record checks and unified integer parsing

Add [`EventValidationEmitter`](../../tools/Galaxy.SchemaGen/EventValidationEmitter.gs)
to emit `SessionEventValidation.g.gs` containing `SessionEventRecordValidator`.
The validator inspects `JsonElement` directly with zero reflection and enforces:

- missing required fields (at top level or inside nested objects/maps/arrays) -> `Invalid`;
- wrong JSON value types, invalid closed `enum` values, or `null` for
  non-nullable required fields -> `Invalid`;
- duplicate object members, numbers outside the annotated `decimal`
  representation, or malformed RFC 3339 payload `date-time` values -> `Invalid`;
- keys that collide after surrogate replacement in a typed map -> `Invalid`;
  distinct opaque members outside typed maps remain in the raw payload;
- `minLength` and `maxLength` in event payloads count Unicode code points,
  not UTF-16 code units;
- exact `oneOf` single-match counting (`matches == 1`) distinct from `anyOf`
  (`matches >= 1`);
- unified 64-bit integer acceptance via `ContractValidation.IsInt64`/`IsUInt64`
  paired with `ContractInt64Converter`/`ContractUInt64Converter` on the
  source-generated JSON contexts, so integral JSON numbers such as `1.0` both
  validate and bind consistently without altering `RawData`;
- a numeric representation chosen for an event value carries through
  references and branches, including signed and unsigned overrides of `number`;
- unknown extra fields at every level -> ignored (`Valid`);
- explicit `null` is treated as absent only when no applicable, unconditional
  same-object constraint requires that field, including through references;
- array and object keywords apply only to instances of the relevant kind;
  they do not imply an authored `type` constraint;
- unknown `x-extensible-enum` string values -> `Valid`;
- unknown event types -> `UnknownType` (tolerated for forward compatibility).

[`EventEnvelopeReader`](../../src/Galaxy.Runtime.Core/Events/EventEnvelopeReader.gs)
invokes `SessionEventRecordValidator.ValidatePayload` during `Read`, exposes
`Classify` implementing the normative `Keep` / `Skip` / `Invalid` order, and
records the event ID in the typed forward-cursor index only after full
validation and materialization succeed. Envelope-only reads keep their own
index and historical timestamp rules. `IdsUnique` describes the index for the
most recent read operation.

### 4. Required-field writer builders and nested assignment tracking

Add [`EventBuilderEmitter`](../../tools/Galaxy.SchemaGen/EventBuilderEmitter.gs)
to emit `SessionEventBuilders.g.gs` containing:

- recursive `ValidateRequiredAssigned` checks backed by per-property assignment
  flags on every generated `SessionEvents` DTO so omitted nested required value
  or string fields (such as `SessionShutdownCodeChanges.linesAdded` or
  `ModelMetricUsage.input`) are rejected instead of silently zero-filled while
  explicit `0` succeeds. Checks follow nested lists and maps, including root
  collection payloads. A required nullable field must be assigned, but may
  be assigned `null`;
- fluent `<DtoName>Builder` classes for every nested object DTO (such as
  `SessionShutdownCodeChangesBuilder`, `ModelMetricBuilder`,
  `ModelMetricUsageBuilder`, `WorkingDirectoryContextBuilder`);
- one `<Variant>Builder` per public event (inheriting `SessionEventBuilder`)
  with required-fields constructors, fluent `With*` setters (including nested
  builder and string overloads), full payload validation, and pinned-ephemeral
  envelope enforcement. Generated builder names share the contract type
  registry; conflicting type, member, parameter, and normalized validator names
  fail generation with `SG024`. Schema-derived constructor parameters use
  G# escaped identifiers; collision checks compare their unescaped names.
  Event builders do not support kind-discriminated
  unions: generation rejects them at the payload root or in nested payload
  schemas, including within collections. Payload schemas may reference other
  payload definitions, but not event record definitions. Generation also
  rejects references to named contract types that were not emitted. Required
  assignments are checked through named collection values, inline lists and
  maps, and nullable wrappers. Recursive schemas are supported; cyclic DTO
  instances and unsupported assignment projections are rejected.

[`EventEnvelopeWriter`](../../src/Galaxy.Runtime.Core/Events/EventEnvelopeWriter.gs)
validates known event payloads on both raw `Create`/`Bridge` and typed
`CreateEvent` before emitting or advancing the parent chain, so invalid records
are rejected without mutating `parentId`.

## Alternatives Considered

- **Runtime JSON Schema interpreter over the embedded bundle:** Rejected because
  building an interpreter duplicates static structure already known at generation
  time and adds allocation and complexity in NativeAOT startup paths.
- **Relying on STJ `[JsonRequired]` / DTO deserialization for record checks:**
  Rejected because STJ deserialization cannot distinguish all persisted-record
  rules (such as optional explicit `null` treated as absent, closed enum
  validation, and integer-vs-float checks) without custom metadata hooks.
- **Allowing plain DTO object initializers for writer emission:** Rejected
  because default-initialized DTO properties silently write empty strings or
  zero integers when a caller forgets a required field.

## Consequences

- `ContractGenerator` now produces nine deterministic `.g.gs` files checked by
  `Galaxy.SchemaGen golden --check`; `schema lint` and `compat` remain green
  against the P01.09 baseline.
- Generation admits reference-based choices and the supported payload fields
  inside named event definitions without widening the interim RPC profile
  ([ADR-0037](0037-conservative-string-literal-codegen.md)).
- Both the fixture probe and the production `Galaxy.Contracts` lifecycle probe
  compile and execute under JIT and full-trim NativeAOT (`PublishAot=true`,
  `TrimMode=full`) with zero `IL2xxx`/`IL3xxx` warnings.
- [`SessionEventUnionTests`](../../test/Galaxy.SchemaGen.Tests/SessionEventUnionTests.gs)
  and [`EventEnvelopeTests`](../../test/Galaxy.Base.Tests/EventEnvelopeTests.gs)
  verify minimal and full byte-identical golden round-trips for all ten events,
  exact diagnostic constant catalogs, unknown extensible-enum preservation,
  record checks, `JsonNode` transforms, and required-field builder enforcement.
