# S2: `gsgen` Polymorphic JSON in a NativeAOT RPC Executable — Findings

- **Spike:** S2 (`P00.04`)
- **Date (UTC):** 2026-12-17
- **Toolchain:** `.NET SDK 11.0.101` (Runtime `11.0.1`), `Gsharp.NET.Sdk 0.6.85` (`gsc` + `gsgen`)
- **Local Verification Target:** `linux-x64` (JIT Release + NativeAOT Release `PublishAot=true`, `TrimMode=full`)
- **CI Verdict Status:** `go` — verified across all 8 native matrix targets in CI run [50111287117](https://github.com/intergalactive/galaxy/actions/runs/50111287117); see [VERDICT.md](VERDICT.md).

## 1. P01 Code Generator Design Decision: `fallback` (Envelope + `switch`)

**Recommendation for P01:** Use the **fallback design** — a `gsgen`-generated `SessionEventEnvelope` DTO (`id`, `timestamp`, `parentId`, `type: string`, `data: JsonElement`, optional `ephemeral`, optional `agentId`), `gsgen`-generated strongly-typed payload DTOs (`SessionStartData`, `UserMessageData`, `AssistantMessageData`, `ToolExecutionCompleteData`, ...), and a generated `switch` dispatcher into a closed G# `sealed class SessionEvent` hierarchy whose fallback variant is `UnknownSessionEvent(envelope, rawData)` — **NOT** native `System.Text.Json` `@JsonPolymorphic`.

### Empirical Evidence Against Native STJ `@JsonPolymorphic` (`.NET 11.0.1` + `gsgen`)

Reproducibly verified over Content-Length stdio RPC (`probe.nativePolymorphism`) on both JIT and NativeAOT (`PublishAot=true`, `TrimMode=full`):

| Test Case | Configuration | Observed `.NET 11.0.1` + `gsgen` Behavior | Implication for P01 |
| --- | --- | --- | --- |
| Known event with `"type"` last (`AllowOutOfOrderMetadataProperties = true`) | `NativePolyEventBase` with `@JsonPolymorphic(TypeDiscriminatorPropertyName = "type", IgnoreUnrecognizedTypeDiscriminators = true)` + `@JsonDerivedType` | Dispatched cleanly to `NativeSessionStartEvent`. | Out-of-order discriminator works natively for known types, **but** see below. |
| Unknown event without `"type"` property (with `@JsonExtensionData`) | `NativePolyEventBase` | Deserialized to base `NativePolyEventBase`, **silently dropped `"type"`** (`ExtensionData.ContainsKey("type") == false`), and omitted `"type"` entirely on re-serialization. | **Blocker:** Violates unknown-event preservation (cannot recover unknown event's `type` string or round-trip it). |
| Unknown envelope fields on known/unknown events with `@JsonExtensionData` | `NativePolyEventBase` | Unknown top-level properties (e.g. `extraTopField`, `ignoredEnvelopeExtra`) were captured in `ExtensionData` and re-emitted (`knownExtensionDataKeyCount == 1`). Without `@JsonExtensionData`, unknown events also lose raw `data`. | **Blocker:** Cannot simultaneously ignore unknown envelope fields at every nesting level and preserve raw `data` for unknown events. |
| Base class declaring `@JsonPropertyName("type")` alongside `@JsonPolymorphic(TypeDiscriminatorPropertyName = "type")` | `NativeCollidingBaseEvent` | Threw `System.InvalidOperationException`: *"The type 'Spike.S2.Json.NativeCollidingDerivedEvent' contains property 'type' that conflicts with an existing metadata property name. Consider either renaming it or ignoring it with JsonIgnoreAttribute."* | **Blocker:** STJ forbids binding the discriminator property on the model. |
| Source-generated fast-path serializer | `gsgen` output (`SpikeJsonContext.*.g.gs`) | `NativePolyEventBase` emitted `SerializeHandler: nil` (polymorphic base types opt out of STJ fast-path serialization), whereas `SessionEventEnvelope` emitted a full fast-path `SessionEventEnvelopeSerializeHandler`. | Fallback design also unlocks STJ source-generated fast-path serialization and exhaustive G# `switch` over `sealed class SessionEvent`. |

### Why the Fallback Design Satisfies Every P01 Contract

1. **Out-of-order `"type"` discriminator:** `SessionEventEnvelope` is an ordinary DTO, so `"type"` may appear anywhere (including last) for both known and unknown events (`AllowOutOfOrderMetadataProperties = true` is also preserved on `@JsonSourceGenerationOptions`).
2. **Unknown event fidelity:** `UnknownSessionEvent` preserves both the exact unknown `type` discriminator string and the cloned raw `data` (`JsonElement`) verbatim across deserialization and re-serialization.
3. **Unknown fields ignored at every nesting level:** STJ's default `JsonUnmappedMemberHandling.Skip` drops unknown fields on the envelope, inside `data`, and inside nested payload objects/arrays cleanly for known events, while keeping unknown events' `data` payload opaque and intact.
4. **Exhaustive G# dispatch:** Declaring `public sealed class SessionEvent` lets callers write exhaustive `switch` expressions/statements over all known event types plus `UnknownSessionEvent` with zero `default:` fallback.
5. **Zero reflection & NativeAOT compatibility:** Every deserialization (`JsonSerializer.Deserialize(envelope.Data, context.<TData>)`) and serialization (`JsonSerializer.SerializeToElement(evt.Data, context.<TData>)` + `JsonSerializer.SerializeToUtf8Bytes(envelope, context.SessionEventEnvelope)`) uses `gsgen`-generated `JsonTypeInfo<T>` exclusively.

## 2. `gsgen` (`System.Text.Json.SourceGeneration`) Verification

- `Gsharp.NET.Sdk 0.6.85` automatically resolves `System.Text.Json.SourceGeneration` from the `.NET 11` targeting pack via `_GsharpResolveAnalyzers` and executes it through `gsgen` before `CoreCompile`.
- Building `Spike.S2.Json.gsproj` (both JIT and NativeAOT) emits **29 `.g.gs` files** under `obj/**/gsgen/` (including `SpikeJsonContext.g.gs`, `SpikeJsonContext.GetJsonTypeInfo.g.gs`, `SpikeJsonContext.PropertyNames.g.gs`, `SpikeJsonContext.SessionEventEnvelope.g.gs`, all known payload DTO `.g.gs` files, and the native polymorphism probe `.g.gs` files) plus `gsgen.manifest`.
- `SpikeJsonContext.g.gs` carries `@System.CodeDom.Compiler.GeneratedCodeAttribute("System.Text.Json.SourceGeneration", "11.0.15.7004")`, `partial class SpikeJsonContext : JsonSerializerContext, IJsonTypeInfoResolver`, and `AllowOutOfOrderMetadataProperties: true`.
- `SpikeJsonContext.SessionEventEnvelope.g.gs` emits the direct `Utf8JsonWriter` fast-path `SessionEventEnvelopeSerializeHandler`.
- **Trim & AOT diagnostics:** `dotnet build -c Release` and `dotnet publish -c Release -r linux-x64 -p:PublishAot=true -p:TrimMode=full` both completed with **0 warnings, 0 errors, and 0 `IL2xxx`/`IL3xxx` diagnostics**.
- **Note for P01 on string escaping:** `JsonSourceGenerationOptions` cannot specify a custom `JavaScriptEncoder` via attribute arguments; `SpikeJsonContext.Default` uses `JavaScriptEncoder.Default` (which HTML-escapes `<`, `>`, `&`, `+`, `'`). If P01 needs relaxed JSON escaping on DTO serialization, construct a static `SpikeJsonContext(JsonSerializerOptions{... Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping})` using the `gsgen`-generated `init(options JsonSerializerOptions)` constructor.

## 3. JSON Fidelity Findings (`JsonNode` / `JsonObject` / `JsonDocument`)

| Fidelity Requirement | `.NET 11.0.1` Native Behavior | Spike S2 Implementation & Verification |
| --- | --- | --- |
| Property order preservation | `JsonObject` maintains insertion order at every nesting depth. | Verified via `fidelity.roundtrip` and `fidelity.inspect` against `inputs/fidelity/property-order.json` and `goldens/fidelity/property-order.expected.json` (nested objects & arrays of objects). |
| Missing key vs explicit `null` | `JsonObject.ContainsKey(k)` is `false` for absent keys and `true` (with value `nil`) for `"k": null`. | Verified via `fidelity.roundtrip` and `fidelity.inspect` against `inputs/fidelity/missing-vs-null.json` and `goldens/fidelity/missing-vs-null.expected.json`. |
| Exact `-2^63` and `2^64 - 1` (`int64.MinValue` / `uint64.MaxValue`) | `JsonElement.TryGetInt64` / `TryGetUInt64`, `JsonValue.Create(int64)` / `JsonValue.Create(uint64)`, and `JsonElement.GetRawText()` preserve all 64 bits without `float64` coercion. | Verified `-9223372036854775808` and `18446744073709551615` via both raw `JsonNode` round-trip and programmatic `JsonValue.Create` against `inputs/fidelity/int64-uint64-bounds.json` and `goldens/fidelity/int64-uint64-bounds.expected.json`. |
| Lone-surrogate escapes (`"\ud800"`, `"\udc00"`, `"\udfff"`) | `JsonNode.Parse` and `JsonDocument.Parse` accept `\ud800`, **but** `JsonNode.ToJsonString()`, `JsonDocument.WriteTo()`, `JsonElement.GetString()`, and `JsonProperty.Name` **throw** `System.InvalidOperationException: Cannot read incomplete UTF-16 JSON text as string with missing low surrogate.` | `JsonFidelityCodec` inspects raw JSON string tokens (`JsonElement.GetRawText()`) and property names (`Utf8JsonReader.ValueSpan`) with an escape-aware scanner (`ContainsLoneSurrogateEscape` / `ContainsLoneSurrogateEscapeUnquoted`, distinguishing lone surrogates from valid surrogate pairs `\ud83d\ude00` and escaped backslashes `\\ud800`) and emits lone-surrogate values and property names via raw UTF-8 token output / `Utf8JsonWriter.WriteRawValue(..., skipInputValidation: true)`. Programmatic .NET `string` values containing unpaired UTF-16 surrogates are escaped as `\uXXXX`. For DTO event serialization/deserialization, `SpikeJsonContext.EventContext` registers AOT-safe `LoneSurrogateSafeStringConverter` and `LoneSurrogateSafeJsonElementConverter` (`HandleNull = true`, emitting validated `value.GetRawText()` verbatim via `WriteRawValue(..., true)`) so typed string fields, tool request `arguments`, and unknown event `data` preserve lone surrogates, whitespace, and escape spellings verbatim. |

**Important corollaries for P01 / runtime layers:**
1. **Lone surrogates:** Because `JsonElement.WriteTo()`, `Utf8JsonReader.GetString()`, and `JsonProperty.Name` throw `InvalidOperationException` on unpaired surrogates, event and RPC serialization contexts should register AOT-safe `LoneSurrogateSafeStringConverter` and `LoneSurrogateSafeJsonElementConverter`, and raw JSON pass-throughs should detect lone-surrogate property names via `Utf8JsonReader`. Programmatic `JsonObject` keys bypass that scanner. `WritePropertyName` replaces unpaired surrogates with U+FFFD, so the codec writes affected objects with the same `\uXXXX` key encoder used for string dictionaries.
2. **Optional opaque `JsonElement` fields (missing vs explicit `null`):** Model optional opaque payloads such as `ToolRequestItem.Arguments` as non-nullable `JsonElement` (`default = JsonValueKind.Undefined`) with `@JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)` (and `HandleNull = true` on `JsonConverter[JsonElement]`) rather than `JsonElement?` with `WhenWritingNull`, so `"arguments":null` stays `"arguments":null` while an omitted `"arguments"` key stays omitted.
3. **Shutdown with idle stdin:** `Console.OpenStandardOutput()` silently swallows `EPIPE` on Unix and `ERROR_BROKEN_PIPE`/`ERROR_NO_DATA` on Windows. An unbuffered `FileStream` over `STDOUT_FILENO` / `STD_OUTPUT_HANDLE` surfaces these errors. `WaitAsync` on the read task uses the linked connection token, so a writer failure (exit `1`) or caller cancellation (exit `0`) ends the wait even if stdin ignores cancellation. The detached read retains its buffers until completion, and cleanup observes any late fault.

## 4. Reflection-Disabled Runtime Proof

- `Spike.S2.Json.gsproj` sets `GalaxyEnforceProductAnalyzers=true` (before `Sdk.props`), `<TrimMode>full</TrimMode>`, and `<JsonSerializerIsReflectionEnabledByDefault>false</JsonSerializerIsReflectionEnabledByDefault>`.
- RPC method `probe.reflection` invokes un-contexted `JsonSerializer.Serialize(UnregisteredReflectionProbePayload("reflection-probe"))` via an isolated helper (`ReflectionProbe.InvokeUncontextedSerialize`) carrying the only `@UnconditionalSuppressMessage("Trimming", "IL2026", ...)` and `@UnconditionalSuppressMessage("AOT", "IL3050", ...)` annotations in the project. Zero suppressions exist anywhere in the DTO, context, framing, or fidelity paths.
- In **both JIT and NativeAOT** builds, invoking `probe.reflection` throws `System.InvalidOperationException` (*"Reflection-based serialization has been disabled for this application..."*), returns JSON-RPC error `-32001` with `data.isReflectionEnabledByDefault == false`, and never returns a `"result"`.

## 5. Release `linux-x64` NativeAOT Binary Size (Baseline for S7 & S11)

Measured with `dotnet publish -c Release -r linux-x64 -p:PublishAot=true -p:TrimMode=full -p:GalaxyBuildRid=linux-x64` (0 warnings, 0 `IL2xxx`/`IL3xxx` diagnostics):

| Artifact | Binary Size (bytes) | Binary Size (MiB) | Notes |
| --- | ---: | ---: | --- |
| `Spike.S1.Transport` (S1 reference, `JsonDocument` + `Utf8JsonWriter`) | `2,100,984` | `2.00 MiB` | Stdio `PipeReader`/`Channel` framing without `JsonSerializerContext` or `JsonNode`. |
| `Spike.S2.Json` (S2 full executable) | `3,541,840` | `3.38 MiB` | Adds `gsgen`-generated `SpikeJsonContext` (29 `.g.gs` files), `SessionEventCodec` + lone-surrogate converters, `JsonNode`/`JsonObject`/`Utf8JsonReader` fidelity codec, strict JSON-RPC 2.0 server with outbound frame cap and broken-pipe shutdown, and native polymorphism + reflection probes. Separate `.dbg` symbol file: `7.03 MiB`. |
| **Delta (S1 -> S2)** | **`+1,440,856`** | **`+1.37 MiB`** | Incremental NativeAOT footprint for source-generated STJ DTOs + `JsonNode`/`JsonObject` under `TrimMode=full`. |

## 6. Test Results & JIT == NativeAOT Parity

- **CI 8-Target Native Matrix ([run 50111287117](https://github.com/intergalactive/galaxy/actions/runs/50111287117)):** **40 / 40 passed** on every native target (`linux-x64`, `linux-arm64`, `linux-musl-x64`, `linux-musl-arm64`, `osx-x64`, `osx-arm64`, `win-x64`, `win-arm64`), with 0 warnings and 0 `IL2xxx`/`IL3xxx` diagnostics.
- **Post-review 8-target matrix ([run 50116766982](https://github.com/intergalactive/galaxy/actions/runs/50116766982), `238337e`):** **45 / 45 passed** on each target, adding regression coverage for verbatim noncanonical opaque `JsonElement` payloads (`inputs/events/unknown.noncanonical.json` + `goldens/events/unknown.noncanonical.expected.json`), explicit JSON-RPC 2.0 `"id": null` requests, and `maxOutboundBodyBytes`-bounded fallback error responses with huge string IDs.
- **Expanded local `linux-x64` suite:** **47 / 47 passed**, including two new in-process cases for programmatic lone-surrogate keys and caller cancellation during an uninterruptible stdin read. These two cases were not part of the 45-case matrix.
- **JIT == NativeAOT parity:** `JitAndNativeAot_ProduceByteIdenticalRpcResponses` confirmed exact byte-for-byte identical JSON-RPC response frames across JIT and NativeAOT for `ping`, all 9 event fixtures, `probe.nativePolymorphism`, all 4 fidelity fixtures, lone-surrogate property names, and `probe.reflection`.

## 7. G# Language & Toolchain Observations (No Blocking Gaps)

No blocking G# gaps were encountered in S2 (`gsgen` + `System.Text.Json.SourceGeneration` + `PublishAot=true` + `TrimMode=full` worked end-to-end with 0 warnings and 0 errors). Two non-blocking G# language conventions worth keeping in P01's code generator:

1. **Auto-property initialization (`GS0640`):** `gsc 0.6.85` does not support property initializers (`public prop Id string = ""`). P01's emitted `partial class` DTOs must declare `public prop Name Type` and initialize default values inside `public init() { ... }`.
2. **`sealed class` base constructor visibility (`GS0380`):** `gsc 0.6.85` restricts `protected` members to `open class`. Closed `public sealed class` hierarchies (such as `SessionEvent`) should declare `internal init(...)` on the base class instead of `protected init(...)`.
