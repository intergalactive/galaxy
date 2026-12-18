# S2: `gsgen` Polymorphic JSON in a NativeAOT RPC Executable

- **Spike:** S2
- **Overall Verdict:** `go`
- **Toolchain:** `.NET SDK 11.0.101` (Runtime `11.0.1`), `Gsharp.NET.Sdk 0.6.85` (`gsc` + `gsgen`)
- **Initial matrix (table below):** https://github.com/intergalactive/galaxy/actions/runs/50111287117
- **CI Run:** https://github.com/intergalactive/galaxy/actions/runs/50116766982

```p00-exit
{
  "spike": "S2",
  "p00Acceptance": "pass",
  "targets": {
    "linux-x64": "pass", "linux-arm64": "pass",
    "linux-musl-x64": "pass", "linux-musl-arm64": "pass",
    "osx-x64": "pass", "osx-arm64": "pass",
    "win-x64": "pass", "win-arm64": "pass"
  },
  "blocks": []
}
```

## Summary

Select the **fallback** design for P01's code generator: a `gsgen`-generated `SessionEventEnvelope` DTO (`id`, `timestamp`, `parentId`, `type: string`, `data: JsonElement`, optional `ephemeral`, optional `agentId`), `gsgen`-generated strongly-typed payload DTOs, and a generated `switch` dispatcher into a closed G# `sealed class SessionEvent` hierarchy with `UnknownSessionEvent(envelope, rawData)`. Empirical probing confirmed that native `System.Text.Json` `@JsonPolymorphic` cannot meet P01's contracts because it drops unrecognized `"type"` discriminators, throws on base-class `"type"` properties, and opts polymorphic base types out of fast-path serialization.

All eight native targets passed **40/40** tests each (JIT Release + NativeAOT Release with `PublishAot=true`, `TrimMode=full`, and `JsonSerializerIsReflectionEnabledByDefault=false`) in CI run `50111287117`, with **0 warnings, 0 errors, and 0 `IL2xxx`/`IL3xxx` diagnostics**. The stripped Release `linux-x64` NativeAOT executable (`Spike.S2.Json`) measured **3,541,840 bytes (3.38 MiB)** (`+1.37 MiB` over the S1 `2.00 MiB` reference). Following this CI run, review hardening added `maxOutboundBodyBytes`-bounded fallback error encoding with admitted request-ID overhead reservation, JSON-RPC 2.0 explicit `"id": null` request support, and verbatim `GetRawText()` serialization for opaque `JsonElement` payloads (with a noncanonical input fixture), bringing the local `linux-x64` suite to **45/45** passing. See [FINDINGS.md](FINDINGS.md) for the full empirical matrix and design notes.

The [subsequent green run](https://github.com/intergalactive/galaxy/actions/runs/50116766982) at `238337e` passed 45/45 on each of the eight targets and validated the verdict. The two newer tests for programmatic lone-surrogate keys and caller cancellation on idle stdin bring the local `linux-x64` suite to 47/47; neither was in that run.

## Target Verdicts

| RID | Verdict | CI Run | Notes |
| --- | --- | --- | --- |
| `linux-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111287117/attempts/1 | 40/40 passed (61 s); JIT + NativeAOT (`TrimMode=full`), 0 IL warnings, byte-identical RPC parity. |
| `linux-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111287117/attempts/1 | 40/40 passed (81 s); JIT + NativeAOT (`TrimMode=full`), 0 IL warnings, byte-identical RPC parity. |
| `linux-musl-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111287117/attempts/1 | 40/40 passed (60 s) in `alpine:3.21`; JIT + NativeAOT (`TrimMode=full`), 0 IL warnings. |
| `linux-musl-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111287117/attempts/1 | 40/40 passed (145 s) in `alpine:3.21`; JIT + NativeAOT (`TrimMode=full`), 0 IL warnings. |
| `osx-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111287117/attempts/1 | 40/40 passed (246 s); JIT + NativeAOT (`TrimMode=full`), 0 IL warnings. |
| `osx-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111287117/attempts/1 | 40/40 passed (67 s); JIT + NativeAOT (`TrimMode=full`), 0 IL warnings. |
| `win-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111287117/attempts/1 | 40/40 passed (139 s); JIT + NativeAOT (`TrimMode=full`), 0 IL warnings. |
| `win-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50111287117/attempts/1 | 40/40 passed (186 s); JIT + NativeAOT (`TrimMode=full`), 0 IL warnings. |

## Verified Behavior

- **`gsgen` source generation & zero reflection:** `Gsharp.NET.Sdk 0.6.85` emitted 29 `.g.gs` files (including fast-path `SessionEventEnvelopeSerializeHandler` and `AllowOutOfOrderMetadataProperties: true`) with 0 `IL2xxx`/`IL3xxx` warnings. `probe.reflection` failed with `InvalidOperationException` (`-32001`, `isReflectionEnabledByDefault: false`) in both JIT and NativeAOT.
- **Polymorphic event dispatch & unknown preservation:** Known events, out-of-order `"type"` discriminators, ignored unknown nested fields, explicit `"arguments": null` vs omitted `"arguments"`, and verbatim opaque `JsonElement` payloads (retaining whitespace, `\u0061` escape spellings, and lone surrogates) all round-tripped identically across JIT and NativeAOT.
- **JSON fidelity & RPC framing:** Verified exact nested property order, missing-key vs explicit-`null` distinction, lossless `-2^63` (`int64.MinValue`) and `2^64 - 1` (`uint64.MaxValue`), lone UTF-16 surrogate escapes in values and property names, explicit JSON-RPC `"id": null` requests, bounded `maxOutboundBodyBytes` fallback errors even for oversized string IDs, and prompt broken-stdout exit with code `1`.

## G# Gaps

None. Zero blocking G# toolchain gaps were encountered. Non-blocking G# 0.6.85 conventions for P01's code generator (initializing auto-properties in `init()` due to `GS0640` and declaring `internal init(...)` on `sealed class` bases due to `GS0380`) are documented in [FINDINGS.md](FINDINGS.md#7-g-language--toolchain-observations-no-blocking-gaps).
