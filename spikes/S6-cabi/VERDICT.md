# S6: NativeAOT `UnmanagedCallersOnly` C ABI and C Harness

- **Spike:** S6
- **Overall Verdict:** `pass`
- **Toolchain:** `.NET SDK 11.0.101`, `Gsharp.NET.Sdk 0.6.85` (`PublishAot=true`, `NativeLib=Shared`)
- **CI Run:** https://github.com/intergalactive/galaxy/actions/runs/50003422881/attempts/1

```p00-exit
{
  "spike": "S6",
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

Pure G# NativeAOT shared libraries (`PublishAot=true`, `NativeLib=Shared`) built with `Gsharp.NET.Sdk 0.6.85` compile `@UnmanagedCallersOnly(EntryPoint: "...", CallConvs: []Type{typeof(CallConvCdecl)})`, `unsafe class`, `fixed` pinning, and `unmanaged[Cdecl] (nint, *uint8, nuint) -> void` direct `calli` invocation with zero warnings, zero C# wrappers, and zero compiler workarounds across all 8 native targets.

## Target Verdicts

| RID | Verdict | CI Run | Notes |
| --- | --- | --- | --- |
| `linux-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50003422881/attempts/1 | 6/6 tests passed (48 s); `nm -D --defined-only` confirmed exact 5 `T` `galaxy_runtime_*` exports in Release and Debug+TestHooks. |
| `linux-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50003422881/attempts/1 | 6/6 tests passed (43 s); `nm -D --defined-only` confirmed exact 5 `T` `galaxy_runtime_*` exports in Release and Debug+TestHooks. |
| `linux-musl-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50003422881/attempts/1 | 6/6 tests passed (64 s) in `alpine:3.21`; `nm -D --defined-only` confirmed exact 5 `T` `galaxy_runtime_*` exports. |
| `linux-musl-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50003422881/attempts/1 | 6/6 tests passed (56 s) in `alpine:3.21`; `nm -D --defined-only` confirmed exact 5 `T` `galaxy_runtime_*` exports. |
| `osx-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50003422881/attempts/1 | 6/6 tests passed (214 s); `nm -gU` confirmed exact 5 `S` (`__TEXT,__managedcode`) `_galaxy_runtime_*` exports. |
| `osx-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50003422881/attempts/1 | 6/6 tests passed (26 s); `nm -gU` confirmed exact 5 `S` (`__TEXT,__managedcode`) `_galaxy_runtime_*` exports. |
| `win-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50003422881/attempts/1 | 6/6 tests passed (93 s); `dumpbin /exports` confirmed exact 5 `galaxy_runtime_*` exports with MSVC `cl` C11 harness. |
| `win-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50003422881/attempts/1 | 6/6 tests passed (112 s); `dumpbin /exports` confirmed exact 5 `galaxy_runtime_*` exports with MSVC ARM64 `cl` C11 harness. |

## Export Table Results

Every target exported the exact 5 `galaxy_runtime_*` C ABI symbols and zero unintended managed/user exports in both Release (`GalaxyTestHooks=false`) and Debug (`GalaxyTestHooks=true`) NativeAOT builds:

1. `galaxy_runtime_host_start`
2. `galaxy_runtime_host_shutdown`
3. `galaxy_runtime_connection_open`
4. `galaxy_runtime_connection_write`
5. `galaxy_runtime_connection_close`

Platform-specific binary symbol observations:
- **Linux ELF (`linux-x64`, `linux-arm64`, `linux-musl-x64`, `linux-musl-arm64`):** `nm -D --defined-only libSpike.S6.Cabi.so` reports all 5 functions as `T <symbol>@@V1.0`, alongside `.NET 11` runtime data descriptor `D DotNetRuntimeContractDescriptor@@V1.0` and version symbol `A V1.0`.
- **macOS Mach-O (`osx-x64`, `osx-arm64`):** `nm -gU libSpike.S6.Cabi.dylib` reports all 5 functions as `S _<symbol>` (NativeAOT places managed exports in custom Mach-O section `__TEXT,__managedcode`), alongside `D _DotNetRuntimeContractDescriptor`.
- **Windows PE (`win-x64`, `win-arm64`):** `dumpbin /exports Spike.S6.Cabi.dll` reports all 5 plain C symbol names, alongside `DotNetRuntimeContractDescriptor`.

## Verified C ABI Behaviors

1. **Export table check:** Strict equality on all 5 `galaxy_runtime_*` symbols and zero unintended user exports across both Release and Debug+`GalaxyTestHooks` builds.
2. **3-chunk `Content-Length` framed echo + immediate overwrite + dedicated thread:** C11 harness splits `Content-Length: 4\r\n\r\nping` across 3 writes and immediately overwrites each input buffer with `0xAA` upon return, followed by two additional framed writes; asserts byte-exact framed echoes in FIFO order, faithful `user_data` round-trip, zero concurrent callback overlap, and delivery exclusively on the same dedicated non-caller thread (`cabi-outbound`).
3. **Re-entrant close rejection:** Calling `galaxy_runtime_connection_close`, `galaxy_runtime_connection_open`, and `galaxy_runtime_host_shutdown` from inside `on_outbound` all return `0`; retrying `galaxy_runtime_connection_close` after the callback returns yields `1`, and a subsequent close yields `0`.
4. **Blocked-delivery 5 s timeout on injected clock:** Blocking `on_outbound` on a condvar barrier and advancing `ManualTimeProvider` via `GALAXY_TEST_CLOCK` (`ClockHookServer`) verifies `connection_close` remains waiting at 4.9 s, returns `0` immediately at 5.0 s while discarding queued undelivered frames and rejecting new writes, and returns `1` on retry after the callback unblocks.
5. **Forced internal fault containment:** Sending a framed `"fault"` payload throws `InvalidOperationException` inside the managed echo engine; `galaxy_runtime_connection_write` catches it at the C ABI boundary and returns `0`, the native host process survives, and subsequent framed messages succeed cleanly.
6. **Release clock-hook stripping:** Passing `GALAXY_TEST_CLOCK` to the Release shared library triggers `NotSupportedException` inside `RuntimeClock.CreateForProcess()`, contained at `galaxy_runtime_host_start` returning `0`.

## G# Gaps

None.
