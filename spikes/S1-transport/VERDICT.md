# S1: Pipelines/Channels Stdio Transport

- **Spike:** S1
- **Overall Verdict:** `pass-with-workaround`
- **Date (UTC):** 2026-12-17
- **Target Branch / Commit:** `p00-03-spike-s1` (`1a6f1f1d6f12bf00f67e77907039a4c95573e9f5`)
- **Primary CI Run:** https://github.com/intergalactive/galaxy/actions/runs/50101841274/attempts/1

## Target Verdicts

All eight native targets passed the 24 cases in `Spike.S1.Tests` at `1a6f1f1`. Each total includes JIT and NativeAOT (`PublishAot=true`) subprocess cases, async surface tests and compiler/analyzer probes. No transport publish emitted `IL2xxx`/`IL3xxx` warnings.

The table does **not** cover the two producer-capacity cases added in `41d1181` ([26-case run](https://github.com/intergalactive/galaxy/actions/runs/50117217416)) or later regressions for broken stdout, mixed-request admission, malformed Unicode escapes, numeric-ID canonicalization, reply-size limits, the shared outbound byte budget, and oversized writes. The expanded suite passed 40/40 locally on `linux-x64`.

| RID | Verdict | CI Run | Notes |
| --- | --- | --- | --- |
| `linux-x64` | `pass-with-workaround` | https://github.com/intergalactive/galaxy/actions/runs/50101841274/attempts/1 | Native `ubuntu-24.04`; 24/24 passed. |
| `linux-arm64` | `pass-with-workaround` | https://github.com/intergalactive/galaxy/actions/runs/50101841274/attempts/1 | Native `ubuntu-24.04-arm`; 24/24 passed. |
| `linux-musl-x64` | `pass-with-workaround` | https://github.com/intergalactive/galaxy/actions/runs/50101841274/attempts/1 | Native `alpine:3.21` on `ubuntu-24.04`; 24/24 passed. |
| `linux-musl-arm64` | `pass-with-workaround` | https://github.com/intergalactive/galaxy/actions/runs/50101841274/attempts/1 | Native `alpine:3.21` on `ubuntu-24.04-arm`; 24/24 passed. |
| `osx-x64` | `pass-with-workaround` | https://github.com/intergalactive/galaxy/actions/runs/50101841274/attempts/1 | Native `macos-15-intel`; 24/24 passed. |
| `osx-arm64` | `pass-with-workaround` | https://github.com/intergalactive/galaxy/actions/runs/50101841274/attempts/1 | Native `macos-15`; 24/24 passed. |
| `win-x64` | `pass-with-workaround` | https://github.com/intergalactive/galaxy/actions/runs/50101841274/attempts/1 | Native `windows-2025`; 24/24 passed. |
| `win-arm64` | `pass-with-workaround` | https://github.com/intergalactive/galaxy/actions/runs/50101841274/attempts/1 | Native `windows-11-arm`; 24/24 passed. |

## Transport Feasibility Summary

1. **Framing (`PipeReader` + `SequenceReader<byte>`):**
   - `Spike.S1.Transport` reads raw `stdin` through `System.IO.Pipelines.PipeReader` and parses `Content-Length: <n>\r\n\r\n<body>` frames inside `ContentLengthFrameReader.TryReadFrame` using `System.Buffers.SequenceReader<byte>` (`ref struct` kept strictly out of `async` methods). Incomplete headers retain the scan offset with three bytes of overlap for split delimiters. Each completed header is parsed once.
   - Header names are matched case-insensitively (`StringComparison.OrdinalIgnoreCase`), extra headers are ignored, and the 64 KiB (`65536` bytes including `\r\n\r\n`) header cap is enforced on both terminated and unterminated streams.
   - Within the 16 MiB body limit, string and numeric IDs are budgeted by their raw UTF-8 byte length, reserving room for the largest result or error envelope. An ID over budget receives `-32600` with `id: null` without closing the connection.
2. **10,000-Frame Random-Chunking Verification (JIT + NativeAOT):**
   - Sending 10,000 `ping` frames split across deterministic random chunk sizes (`1 B–64 KiB`, fixed seed `10003`) with mixed header casing and extra headers returned all 10,000 replies complete and in exact sequence order on both JIT and NativeAOT across all 8 native targets.
   - The child's reported `OUTBOUND_BYTES` matched the driver's exact raw stdout byte count to the single byte on every run.
3. **`$/cancelRequest`, Controllable Clock (`GalaxyTestHooks`), and Clean EOF (JIT + NativeAOT):**
   - Sending `sleep` (`60 s` on `RuntimeClock.CreateForProcess()` backed by `ManualTimeProvider` via `ClockHookServer`) followed by `$/cancelRequest` without advancing the clock produced JSON-RPC error `-32800` promptly, and closing `stdin` drained shutdown cleanly with exit status `0` on both JIT and NativeAOT across all 8 targets.
   - Advancing `ManualTimeProvider` by `60 s` completed an active `60 s` `sleep` in milliseconds; closing `stdin` with an uncancelled `sleep` cancelled the connection token and exited `0` promptly.
4. **Outbound Writer Batching:**
   - One dedicated `TaskCreationOptions.LongRunning` writer drains a bounded `Channel<OutboundItem>` (capacity `256`, `AllowSynchronousContinuations=false`) and coalesces up to `64` frames and `256 KiB` per batch. A frame larger than `256 KiB` is written directly without growing the reusable batch buffer. The dedicated writer uses synchronous `Stream.Write` and `Stream.Flush`, counts bytes and frames after a successful write, and counts flushes after a successful flush. A queued `stats` request takes its snapshot after the writer flushes all earlier replies.
   - Redirected stdout uses an unbuffered `FileStream` because `Console.OpenStandardOutput()` suppresses broken-pipe errors. A writer failure cancels the wait for stdin, not just the underlying read, so the process can exit `1` without waiting for EOF.
   - A shared `32 MiB` byte budget covers sleeping requests, queued replies, pending producers, and writes in progress. A reply reserves at least its retained ID size or maximum framed size, whichever is larger; only the writer builds frames. Sleeps reserve this allowance plus their canonical ID key before starting, then transfer the reservation to the reply or release it if abandoned. A sleep that cannot reserve space is rejected without waiting; the server sends a busy error if it fits. Capacity is returned on write or abandonment. While any async request or pending producer is active, the reader does not wait for bytes or channel slots, so `$/cancelRequest` stays responsive. Producer count remains capped at `256`, and excess replies are reported as `DROPPED_OVERLOAD_REPLIES` on stderr at exit. With no async work in flight, backpressure preserves zero-drop FIFO delivery for pipelined bursts of synchronous requests.
5. **Trim & NativeAOT Discipline:**
   - `Spike.S1.Transport.gsproj` sets `GalaxyEnforceProductAnalyzers=true` before `Sdk.props` (`IsAotCompatible=true`, `IsTrimmable=true`, `JsonSerializerIsReflectionEnabledByDefault=false`). Both Release and Debug (`GalaxyTestHooks=true`) NativeAOT publishes produced zero `IL2xxx`/`IL3xxx` warnings across all 8 targets using `JsonDocument` + `Utf8JsonWriter`.

## G# Async & Concurrency Surface Findings

| Construct | Outcome | Verification Details |
| --- | --- | --- |
| `ValueTask` / `ValueTask<T>` | Pass | Synchronous (`IsCompletedSuccessfully == true`) and asynchronous (`await Task.Yield()`) completion paths compile and execute cleanly for both `ValueTask` and `ValueTask[int32]`. |
| `await using` (`IAsyncDisposable`) | Pass | Disposes resources asynchronously in strict LIFO order across both normal scope exit and exception unwinding. |
| `await for` over `IAsyncEnumerable<T>` + `@EnumeratorCancellation` | Pass with workaround | Single-token `.WithCancellation(ct)` forwards into `@EnumeratorCancellation ct` and cancels promptly without advancing `ManualTimeProvider`; direct-token passing (`Generate(directCt)`) is preserved when `.WithCancellation` is omitted. **Caveat:** when BOTH a non-default direct token and `.WithCancellation(withCt)` are passed simultaneously, `gsc 0.6.85` overwrites the parameter with `withCt` instead of emitting `CancellationTokenSource.CreateLinkedTokenSource(directCt, withCt)`, so cancelling `directCt` is silently ignored. **Workaround:** explicitly link multiple tokens via `CancellationTokenSource.CreateLinkedTokenSource` before passing a single token into an async iterator or `.WithCancellation(...)`. |
| `AsyncLocal<T>` | Pass | Flows reliably across `await` continuations and `Task.Run`, while isolating concurrent sibling tasks from each other and from the parent context. |
| `ReaderWriterLockSlim` (`TryEnterReadLock(TimeSpan.FromSeconds(30))`) | Pass | Contending reader calling `TryEnterReadLock(TimeSpan.FromSeconds(30))` acquires the read lock promptly once a writer thread releases the write lock (writer must enter/exit on the same thread; never hold across `await`). |

## Compiler, Analyzer, and Concurrency Primitive Findings

### 1. `await` Inside `lock` (`Fixtures/AwaitInLockFixture`)

- **Empirical result:** Rejected at compile time by `gsc 0.6.85` (exit code `1`) with exact diagnostic:
  `error GS0575: Cannot 'await' in the body of a 'lock' statement: the monitor is thread-affine and reentrant, so a continuation that resumes on another thread would exit a lock it does not hold. Move the awaited work outside the 'lock' (C# spells the same rule CS1996).`
- **Conclusion:** Full safety parity with C# `CS1996`; no gap.

### 2. Roslyn Analyzer Families on `.gsproj` (`Fixtures/AnalyzerProbeFixture`)

| Family | Resolved on `.gsproj` | Runs in `dotnet build` (`gsc`/`gsgen`) | Runs in `IlcCompile` / `PublishTrimmed` | Empirical Evidence |
| --- | --- | --- | --- | --- |
| Roslyn Source Generators (e.g. `System.Text.RegularExpressions.Generator`, `System.Text.Json.SourceGeneration`) | Yes, via `_GsharpResolveAnalyzers` into `@(GsharpAnalyzer)` (`ProjectLanguage=C#`) | **Yes** (executed by `gsgen` before `CoreCompile`) | N/A (generated `.g.gs` compiled before IL link) | `@GeneratedRegex("^ping-[0-9]+$")` emitted `RegexGenerator*.g.gs` and returned `SOURCE_GEN_REGEX_MATCH=True`. (`LibraryImportGenerator` is excluded because `gsc` lowers `@LibraryImport` natively.) |
| `Microsoft.CodeAnalysis.NetAnalyzers` (`CA*`) | **No** (`EffectiveAnalysisLevel` is `""`; `@(Analyzer)` is empty because `Microsoft.NET.Sdk.Analyzers.targets` is gated on `Language == C# \|\| VB`) | **No** | **No** | `EnableNETAnalyzers=true;AnalysisLevel=latest-all;AnalysisMode=All` emitted zero `CA1305`/`CA1822` warnings under `TreatWarningsAsErrors=true`. |
| `ILLink.RoslynAnalyzer` (`IL2xxx`/`IL3xxx` at build time) | Resolved into `@(GsharpAnalyzer)`, not `@(Analyzer)` | **No** (`gsgen` executes source generators only, not `DiagnosticAnalyzer`s) | **Yes** (`IlcCompile` + `ILLink` with `ILLinkWarningLevel=5`) | `JsonSerializer.Serialize(SamplePayload{})` built with 0 warnings in `dotnet build`, then failed `IlcCompile` with `IL2026` and `IL3050`. |
| NuGet Roslyn `DiagnosticAnalyzer`s (e.g. `xunit.analyzers`) | Resolved into `@(GsharpAnalyzer)` | **No** (`gsgen` does not run `DiagnosticAnalyzer`s) | **No** | `Assert.Equal(s, "42")` (`xUnit2000`) built with 0 warnings under `TreatWarningsAsErrors=true`. |
| Native `gsc` diagnostics (`GSxxxx`) & `@(GsharpCodeAnalyzer)` (`/gsanalyzer:`) | Built into `gsc` / project-supplied | **Yes** | N/A | `AwaitInLockFixture` failed `CoreCompile` with `GS0575`. |

### 3. Runtime Concurrency Policy: BCL `Task`/`Channel` vs G# `go`/`chan` (`Fixtures/GoChanProbeFixture`)

- **Recommendation:** Runtime code MUST use **BCL `Task`, `ValueTask`, `CancellationToken`, `TimeProvider`, `PipeReader`, and `System.Threading.Channels.Channel<T>` exclusively** (do not mix G# `go`/`chan` in runtime transport or orchestration code).
- **Evidence & Rationale:**
  - `GoChanProbeFixture` verified that G# `go { ... }` / `chan[T]` (`Gsharp.Runtime.Channels.dll`, closing with `ch.Close()`) builds, NativeAOT-publishes with zero `IL2xxx`/`IL3xxx` warnings, and executes cleanly (`SUM=30`) across all 8 targets.
  - However, BCL `Channel<T>` + `Task` provides essential runtime capabilities required for Galaxy's transport and supervision layers: `BoundedChannelOptions` (`SingleReader`, `SingleWriter`, configurable `FullMode`), allocation-free `TryRead` batch draining (coalescing up to 64 frames per wake-up), `TaskCreationOptions.LongRunning` dedicated thread pinning for blocking stdout writes, first-class `CancellationToken` and `TimeProvider` integration (`Task.Delay(duration, clock, ct)`), direct interop with `PipeReader`/`Stream`/`IAsyncDisposable`, and structured exception propagation via `await` / `Task.WhenAll`. Standardizing on BCL primitives also avoids rooting `Gsharp.Runtime.Channels` (`RootMode="All"` in `Gsharp.NET.Core.Sdk.targets`) and keeps all runtime concurrency consistent.

## G# Gaps

No blocking G# gaps prevent S1 or the BCL stdio transport architecture from shipping. Two non-blocking toolchain caveats were empirically verified and have clean workarounds; upstream `DavidObando/gsharp` issue filing is deferred to repository owners before adding tracked rows here:

1. **Dual-token `@EnumeratorCancellation` overwrite (`gsc 0.6.85`, affects `P02.02`):** Passing both a non-default direct `CancellationToken` argument and `.WithCancellation(withCt)` to an `async` `IAsyncEnumerable[T]` method overwrites the parameter with `withCt` instead of linking both tokens via `CancellationTokenSource.CreateLinkedTokenSource`. Workaround: link tokens explicitly with `CancellationTokenSource.CreateLinkedTokenSource` before passing a single token.
2. **Build-time Roslyn `DiagnosticAnalyzer` execution on `.gsproj` (`Gsharp.NET.Sdk 0.6.85`, affects `P01.02`):** `Microsoft.NET.Sdk.Analyzers.targets` skips non-C#/VB projects and `gsgen` runs Roslyn source generators only (not `DiagnosticAnalyzer`s), so `ILLink.RoslynAnalyzer`, `NetAnalyzers` (`CA*`), and `xunit.analyzers` do not emit diagnostics during `dotnet build`. Workaround: enforce `IL2xxx`/`IL3xxx` via `IlcCompile` (`IlcTreatWarningsAsErrors=true`) and `ILLink` (`ILLinkWarningLevel=5`, `ILLinkTreatWarningsAsErrors=true`) in CI as established by ADR-0001.
