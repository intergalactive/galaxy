# S9: Embedded QuickJS under NativeAOT

- **Spike:** S9
- **Overall Verdict:** `go`
- **Toolchain:** `.NET SDK 11.0.101`, `Gsharp.NET.Sdk 0.6.85`, QuickJS-NG `v0.18.0`
- **CI Run:** https://github.com/intergalactive/galaxy/actions/runs/50093494171

```p00-exit
{
  "spike": "S9",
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

Use QuickJS-NG with a shared library for JIT and static engine linkage for
NativeAOT. All eight native targets passed 20/20 tests each (10 JIT and 10
NativeAOT). The only failure in the December 17, 2026 run was the separate
verdict check: this file was missing.

The Linux x64 Release NativeAOT executable needs no QuickJS sidecar and
produced zero IL warnings. The [measured size](FINDINGS.md#distribution-and-size)
was 3,082,440 bytes (3.08 MB, or 2.94 MiB); the
[PR summary](https://github.com/intergalactive/galaxy/pull/10) labeled it
3.08 MiB.

## Target Verdicts

| RID | Verdict | CI Run | Notes |
| --- | --- | --- | --- |
| `linux-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50093494171/attempts/1 | 20/20 passed (56 s) |
| `linux-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50093494171/attempts/1 | 20/20 passed (65 s) |
| `linux-musl-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50093494171/attempts/1 | 20/20 passed (68 s) |
| `linux-musl-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50093494171/attempts/1 | 20/20 passed (85 s) |
| `osx-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50093494171/attempts/1 | 20/20 passed (226 s) |
| `osx-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50093494171/attempts/1 | 20/20 passed (69 s) |
| `win-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50093494171/attempts/1 | 20/20 passed (149 s) |
| `win-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50093494171/attempts/1 | 20/20 passed (143 s) |

## Verified behavior

- The [interpreter](Spike.S9.QuickJs/Interpreter.gs) limits JavaScript to a
  64 MiB heap, a 1 MiB stack and 1 s of active time. Waiting for a host
  promise neither consumes nor resets that budget. Interrupts are cooperative.
- PAC evaluation disables host calls and uses a 16 MiB heap, a 256 KiB stack
  and 5 s of active time. The [tests](Spike.S9.Tests/SpikeS9Tests.gs) cover
  proxy and direct routing, memory limits and interruption.
- After this CI run, a regression test for embedded NULs brought the local
  Linux x64 total to 22/22. Both hosts preserved the full error message and
  the JSON-escaped return value. See [reproduction steps](FINDINGS.md#reproduction).

## G# Gaps

Zero blocking toolchain gaps. G# 0.6.85 rejects implicit conversion of
`&Method` to an unmanaged Cdecl function pointer (`GS0154`/`GS0156`).
Passing `nint(&Method)` for each `@UnmanagedCallersOnly` callback through
a `nint` parameter on `@DllImport` works in both hosts.

| Gap | Upstream issue | First waiting slice |
| --- | --- | --- |
| Implicit conversion of `&Method` to an unmanaged Cdecl function pointer. | [DavidObando/gsharp#6578](https://github.com/DavidObando/gsharp/issues/6578) | `P07.22` |
