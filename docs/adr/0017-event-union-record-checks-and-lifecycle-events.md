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
as top-level `oneOf` branches referencing named payload definitions while
keeping `SessionEventEnvelope` unchanged for backward compatibility:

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
so every `SessionEvent` carries `RawData` (`JsonElement`) alongside its typed
`Data` property, and `UnknownSessionEvent` additionally preserves the raw
whole-record `RawElement` (`JsonElement`) and re-serializes its opaque payload
unchanged.

Expose reflection-free `JsonNode` transform helpers on `SessionEvent`
(`ToDataNode`, `WithDataNode`, `TransformData`, `TransformDataObject`,
`WithRawData`). Transforms work identically on known variants (re-binding the
typed `Data` view alongside updated `RawData`) and on `UnknownSessionEvent`.
Before handing raw JSON text to `JsonNode.Parse`, `ContractWire` replaces lone
UTF-16 surrogate escapes with `\ufffd` while leaving `RawData` untouched when no
`JsonNode` transform runs.

### 3. NativeAOT-safe per-type record checks

Add [`EventValidationEmitter`](../../tools/Galaxy.SchemaGen/EventValidationEmitter.gs)
to emit `SessionEventValidation.g.gs` containing `SessionEventRecordValidator`.
The validator inspects `JsonElement` directly with zero reflection and enforces:

- missing required fields (at top level or inside nested objects/maps/arrays) -> `Invalid`;
- wrong JSON value types (such as string or non-integer `version`), invalid
  closed `enum` values, or `null` for non-nullable required fields -> `Invalid`;
- unknown extra fields at every level -> ignored (`Valid`);
- explicit `null` for optional fields -> treated as absent (`Valid`);
- unknown `x-extensible-enum` string values -> `Valid`;
- unknown event types -> `UnknownType` (tolerated for forward compatibility).

[`EventEnvelopeReader`](../../src/Galaxy.Runtime.Core/Events/EventEnvelopeReader.gs)
invokes `SessionEventRecordValidator.ValidatePayload` during `Read` and exposes
`Classify` implementing the normative `Keep` / `Skip` / `Invalid` record order.

### 4. Required-field writer builders

Add [`EventBuilderEmitter`](../../tools/Galaxy.SchemaGen/EventBuilderEmitter.gs)
to emit `SessionEventBuilders.g.gs` containing one `<Variant>Builder` per public
event (inheriting `SessionEventBuilder`). Each builder tracks required-field
assignment, exposes both a required-fields constructor and fluent `With*`
setters (including string overloads for `x-extensible-enum` and nullable string
enum fields), validates the resulting payload through
`SessionEventRecordValidator`, and rejects pinned-ephemeral envelopes lacking
`ephemeral: true`.
[`EventEnvelopeWriter.CreateEvent`](../../src/Galaxy.Runtime.Core/Events/EventEnvelopeWriter.gs)
validates and serializes the builder before advancing the parent chain, so an
incomplete builder throws without mutating log state.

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
- Both the fixture probe and the production `Galaxy.Contracts` lifecycle probe
  compile and execute under JIT and full-trim NativeAOT (`PublishAot=true`,
  `TrimMode=full`) with zero `IL2xxx`/`IL3xxx` warnings.
- [`SessionEventUnionTests`](../../test/Galaxy.SchemaGen.Tests/SessionEventUnionTests.gs)
  and [`EventEnvelopeTests`](../../test/Galaxy.Base.Tests/EventEnvelopeTests.gs)
  verify minimal and full byte-identical golden round-trips for all ten events,
  exact diagnostic constant catalogs, unknown extensible-enum preservation,
  record checks, `JsonNode` transforms, and required-field builder enforcement.
