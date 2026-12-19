# ADR-0007: Generated G# Contracts and Open Wire Unions

- **Status:** Accepted
- **Date:** 2026-12-17

The rules below record the original generator design. For current supported
schema forms, lint diagnostics and the replacement of inferred raw JSON with
explicit `x-raw-json`, see [ADR-0041](0041-contract-schema-authoring-profile.md).

## Context

The schemata validated by [ADR-0006](0006-contract-schema-bundle-and-lint.md)
must drive both runtime admission and the SDK. New event and decision types
must survive an older client. Serializers must work with reflection disabled
and with full NativeAOT trimming.

## Decision

[`generate`](../../tools/Galaxy.SchemaGen/ContractGenerator.gs) emits seven
standalone G# files in `Galaxy.Contracts`. The generator validates the same
inputs as `bundle`, orders methods and discriminator cases ordinally, and
preserves authored property order with `JsonPropertyOrder`, except for the
[canonical event envelope order](0014-event-envelope-persistence-and-stability.md). Output is UTF-8
without BOM, with LF and no timestamps. SG024 reports generation ambiguities
such as duplicate method keys across scopes, generated type names or callback
identifiers after converting wire names to G# identifiers. SG025 reports
applicable conditionals, SG026 reports invalid references and resources,
SG027 reports object keywords on effective non-object types, and SG028 reports
other schema forms not allowed by the
[interim generation profile](0037-conservative-string-literal-codegen.md).
Generated helper types and unqualified framework names without type arguments are reserved
in the same collision registry as schema-derived types. Generic-only uses,
such as `Func[...]`, do not reserve the non-generic name.
The [library build](../../src/Galaxy.Contracts/Galaxy.Contracts.gsproj) uses
the bundle's existing build-only host-tool reference to generate sources in
the per-build intermediate tree before `gsgen`. The generator is not a
runtime dependency.

Use `RpcJsonContext.Default` or `SessionEventsJsonContext.Default` and the
corresponding `JsonTypeInfo` for every operation. `gsgen` 0.6.85's fast path
can produce a `GS0155` nullable conversion error for converter-backed fields.
Both contexts therefore use generated metadata for reading **and** writing.
`gsgen` also fails to parse constructed generics in `JsonSerializable`.
Converter-only collection types are rooted through ordinary properties on a
generated metadata holder. No reflection-based serializer fallback is needed.

- Ordinary partial DTOs inherit `Object.ToString` and have no debugger
  display; no fields, including `x-secret`, are formatted. This is not a
  reason to log serialized wire data, which still includes secrets.
- Integers use `int64` or `uint64`. Exact fields `costUsd` and
  `maxSessionCostUsd`, `x-type: decimal` and fields marked as money use
  `decimal`. `OptionalMoney` separates absent, explicit null and a decimal.
  Nullable references and lists in optional fields use closed wrappers with
  `Present` and a typed nullable `Value`. Array item nullability is independent
  of array nullability. Optional opaque or nullable primitive values use `JsonElement` with
  `Undefined` omitted and `Null` emitted. The raw converter writes the original
  token, preserving number lexemes and unpaired surrogate escapes in opaque
  keys and values. Open enums are string wrappers with known string constants.
  Explicit null arms resolve in the same schema scope as the value arms.
  Nullable collection values use nullable value types or, for references,
  converter-backed wrappers because gsgen erases nested reference nullability.
- Typed `additionalProperties` maps use insertion-ordered dictionaries.
  Free-form objects and heterogeneous choices remain raw JSON. Ordinary DTOs
  ignore unknown keys unless they explicitly allow `additionalProperties`;
  then `JsonExtensionData` retains extras after the declared properties.
  Nonempty `patternProperties` also preserves extras: named fields stay typed
  where possible, and map-only shapes use raw JSON rather than one dictionary
  value type. The generator does not evaluate patterns to select value types.
  The extension-data member defaults to `AdditionalProperties`; if an authored
  member uses that name, the bag takes the first free numeric suffix instead.
- Local references use the enclosing schema resource, including named
  and recursive anchors. Recursive edges reuse the generated type for
  the target in that anchor scope. Properties alongside a field reference extend the
  referenced shape. Differing overlapping declarations retain raw JSON for
  the affected fields or map values rather than choosing a schema by branch
  order. Structurally equivalent declarations keep their typed representation;
  equal reference text is not equivalent when resolved in different scopes.
  An unconstrained object alternative also keeps a competing typed map raw
  unless an enclosing constraint restricts all alternatives. An omitted or
  `true` value in an arm does not override an enclosing typed map.
  When a map arm can supply an incompatible value for another arm's named
  field, including through a nested choice, that field holds raw JSON.
  Map rules and named declarations follow the same choice boundaries.
  Equivalent declarations stay typed. An applicable map rule in the same arm
  or an enclosing constraint can preserve the type when its value schema
  exactly matches the named declaration. Omission and `additionalProperties: true`
  are both open at the object-arm boundary. Neither relaxes a constraint from
  an `allOf` sibling. A key exempted by named or pattern properties does not
  inherit the map rule. For a closed arm, an empty pattern map or a set of
  provably nonmatching anchored ASCII literals leaves the key closed. Other
  pattern syntax is treated conservatively without evaluating regular expressions.
  An explicit null arm can be projected out of a two-arm choice while
  retaining the enclosing and selected object fields. If the combined
  shape needs a non-object representation or another discriminator switch,
  keep raw JSON instead of discarding enclosing declarations.
  A numeric arm keeps the enclosing choice's explicit representation.
  Across numeric references, the nearest supported explicit representation
  wins; unannotated aliases inherit it. Optional fields distinguish absent from null.
- Author session events as `oneOf` branches with `properties.type.const` and
  `properties.data`, or an `events` map keyed by type. Author a decision as
  `oneOf` objects with `properties.kind.const` or a single-string `enum`.
  `SessionEvent` and `SessionEventEnvelope` can be split between `definitions`
  and `$defs`; declaring either in both containers is a duplicate.
  Only required literals get constructor defaults. See the
  [fixture schemas](../../test/Fixtures/GeneratedContracts/schema/).
  A generated converter reads the ordinary envelope or raw decision before
  switching on the discriminator. Both paths copy every declared envelope
  field. Known variants use typed payloads unless conflicting `data`
  declarations or common envelope fields would be lost. In that case the
  same known variant exposes `JsonElement` directly. Open common data does not
  force a raw payload if every applicable object arm forbids extra keys.
  Non-object arms do not close objects; enclosing constraints and scoped
  references can prove closure. For a tagged payload, each arm must close or
  preserve valid extra keys in its emitted DTO; a merged extension slot is not
  evidence of retention. Unknown variants retain the
  discriminator and clone the opaque `data` (events) or whole object (flat decisions).
  Envelope-local alternatives do not change the event envelope's string tag
  or its raw `data` slot.
  Flat payloads include shared enclosing fields and reference siblings.
  A `oneOf` can sit alongside a `$ref` to shared fields; multiple
  kind-discriminated groups in the unconditional schema are rejected with
  SG024. A group reached only through `allOf` keeps its whole value as raw
  JSON rather than projecting a union that could discard future-arm fields.
  Tags alone do not narrow mixed value alternatives to objects. A mixed
  composition remains raw unless its types and composition require an object;
  for example, `type: object` can narrow a referenced mixed type. Only
  unconditional declarations through the selected variant's local shape,
  references, and `allOf` supply its tag; conditional declarations remain DTO fields.
  Known flat variants write their generated tag without modifying the payload.
- `ContractRouterTable.Lookup` excludes engine dispatch and records the
  declared scope, dotted implementation path, zero/one params arity, visibility
  and access. `ContractMetadataTable.Lookup` also covers engine methods.
  RPC identity is wire name plus direction; scopes distinguish server/session
  from client callbacks. Shared wire names keep both leaves. The inbound
  declaration keeps its usual name, and shared outbound DTOs use a delimited
  `Outgoing_<stem>_` stem outside the namespace of ordinary wire identifiers.
  Use `LookupIncoming` or `LookupOutgoing` to select a direction. A method-only
  lookup returns no entry only if both directions have rows in that table.
  `ContractExperimentalFieldsTable.Lookup` lists experimental options and
  callbacks for `connect`, `session.create`, `session.resume` and `session.send`.
  It recognizes stability markers inherited through references and composition,
  retaining each declaration's dynamic anchor. Legacy `callbacks` maps follow
  the same parameter traversal and contribute unprefixed names; callbacks
  declared under `properties` use `callbacks.<name>`.
  Declarations in `then`, `else`, `dependentSchemas`, and schema-valued
  `dependencies` contribute to DTOs and admission metadata without promoting
  branch-local requirements. The generator does not evaluate these conditions.
  Only the runtime enforces these policies. SDK access annotations are
  comments; internal server/session calls have separate internal proxies.
- `IContractRpcTransport` queues requests and notifications in call order.
  Session proxies copy parameters with the bound ID, including known
  and unknown union variants. Raw parameter wrappers bind the ID on the
  serialized object; a scalar cannot carry a bound ID and is rejected before
  dispatch. If the DTO's `sessionId` member is raw JSON, the bound ID is still
  emitted as a JSON string, not null. Explicitly nullable RPC results use a nullable
  proxy return and callback result. Each pending request has
  a unique string ID and a scoped token registration sending `$/cancelRequest`
  only until response or connection close, never during result decoding.
  Handlers register by method and, for session callbacks, by session ID.
  Shared prefixes use a `Global` qualifier for the global group. Internal
  callbacks have separate internal interfaces and registration helpers.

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
