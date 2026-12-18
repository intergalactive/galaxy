# S4: Windows ConPTY and Job Objects

- **Spike:** S4
- **Overall Verdict:** `pass`
- **Toolchain:** .NET SDK 11.0.101, Gsharp.NET.Sdk 0.6.85
- **CI Run:** https://github.com/intergalactive/galaxy/actions/runs/50109748011/attempts/1

Both native Windows jobs passed all 21 tests at `dd339ce`. The seven Windows
scenarios each exercised a trimmed JIT executable and a NativeAOT executable.
The run's separate verdict check failed because this evidence file was not
yet present. The [Windows-only workflow](../../.github/workflows/spike-s4.yml)
excludes the other six targets.

```p00-exit
{
  "spike": "S4",
  "p00Acceptance": "pass",
  "targets": {
    "linux-x64": "excluded", "linux-arm64": "excluded",
    "linux-musl-x64": "excluded", "linux-musl-arm64": "excluded",
    "osx-x64": "excluded", "osx-arm64": "excluded",
    "win-x64": "pass", "win-arm64": "pass"
  },
  "blocks": []
}
```

## Target verdicts

| RID | Verdict | CI Run | Notes |
| --- | --- | --- | --- |
| `linux-x64` | `not-run` | — | Outside Windows scope |
| `linux-arm64` | `not-run` | — | Outside Windows scope |
| `linux-musl-x64` | `not-run` | — | Outside Windows scope |
| `linux-musl-arm64` | `not-run` | — | Outside Windows scope |
| `osx-x64` | `not-run` | — | Outside Windows scope |
| `osx-arm64` | `not-run` | — | Outside Windows scope |
| `win-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50109748011/job/154503290160 | 21 passed, 0 skipped (52 s) |
| `win-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50109748011/job/154503290378 | 21 passed, 0 skipped (70 s) |

See [findings and reproduction steps](FINDINGS.md) for standard stream
routing, resize, explicit environment and cwd, window checks, tree teardown
and the exact handle baseline after 100 launches per backend.

## G# gaps

None observed.
