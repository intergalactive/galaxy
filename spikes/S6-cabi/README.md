# Spike S6: NativeAOT `UnmanagedCallersOnly` C ABI and C Harness

## Purpose

Validate that a G# NativeAOT shared library (`PublishAot=true`, `NativeLib=Shared`) compiled with `Gsharp.NET.Sdk` cleanly exports the exact five `galaxy_runtime_*` C ABI symbols, invokes caller-supplied `unmanaged[Cdecl]` function pointers from a dedicated per-connection outbound thread, enforces `Content-Length` framing and buffer-copy isolation, implements the 5-second close/reclamation contract (including re-entrant close rejection and deterministic clock-controlled timeout), and contains all managed exceptions at the C ABI boundary across all 8 native target RIDs.

## Layout

- `Spike.S6.Cabi/` — G# NativeAOT shared library exporting the 5 `galaxy_runtime_*` C ABI entry points (`Exports.gs`, `CabiRuntime.gs`, `ContentLengthFramer.gs`).
- `harness.c` — Portable C11 native host harness using `dlopen`/`dlsym` (Unix) and `LoadLibraryW`/`GetProcAddress` (Windows) to exercise all C ABI scenarios.
- `Spike.S6.Tests/` — xUnit 2 test suite publishing both Release and Debug+`GalaxyTestHooks` NativeAOT shared libraries, compiling `harness.c`, inspecting exported symbols (`nm -D --defined-only`, `nm -gU`, `dumpbin /exports`), and driving every scenario including deterministic 5 s close timeout via `GALAXY_TEST_CLOCK`.
- `VERDICT.md` — Per-target spike verdict record validated by `tools/Galaxy.SpikeCheck`.

## Running Locally

```bash
dotnet test spikes/S6-cabi/Spike.S6.Tests/Spike.S6.Tests.gsproj -c Release --nologo
```
