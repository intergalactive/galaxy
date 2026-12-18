# S8: Tree-sitter Bash and PowerShell Grammars under NativeAOT

- **Spike:** S8
- **Overall Verdict:** `go`
- **Toolchain:** `.NET SDK 11.0.101`, `Gsharp.NET.Sdk 0.6.85`, `tree-sitter v0.27.3`, `tree-sitter-bash v0.25.1`, `tree-sitter-powershell v0.26.6`
- **CI Run:** https://github.com/intergalactive/galaxy/actions/runs/50096508218

```p00-exit
{
  "spike": "S8",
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

Use direct `@LibraryImport` bindings against pinned C sources for the shell parser: a shared sidecar (`libs8_tree_sitter.{so,dylib}` / `s8_tree_sitter.dll`) for JIT and static linkage (`DirectPInvoke` + `NativeLibrary`) for NativeAOT. All eight native targets passed in CI (`50096508218`): 23/23 tests on all six glibc, macOS, and Windows targets, and 22/22 runtime tests on both Alpine musl targets (where only the optional packaged `TreeSitter.DotNet` 1.3.0 JIT tag-query helper test is skipped because the NuGet package has no musl native binaries).

Keep `TreeSitter.DotNet` 1.3.0 out of the runtime: the package audit in [FINDINGS.md](FINDINGS.md#package-audit) confirmed it ships neither a PowerShell grammar nor musl native assets, while its JIT `TreeSitter.Query.Execute` helper works on glibc/macOS/Windows for P21 symbol tag extraction (`definition.function:launch`, `definition.class:Rocket`).

On Linux x64 Release NativeAOT, the stripped standalone executable (`Spike.S8.TreeSitter`, bundling core, both grammars, and the stress probe) measured **3,989,400 bytes** (3.99 MB / 3.80 MiB) with no parser sidecar, only `libm.so.6`, `libc.so.6`, and `ld-linux-x86-64.so.2` in `DT_NEEDED`, and **0 warnings, 0 errors** (zero `IL2xxx`/`IL3xxx` diagnostics). See [FINDINGS.md](FINDINGS.md) for the full NuGet audit, pinned commit hashes, and reproduction commands.

## Target Verdicts

| RID | Verdict | CI Run | Notes |
| --- | --- | --- | --- |
| `linux-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096508218/attempts/1 | 23/23 passed (43 s); 11 JIT + 11 NativeAOT parser tests + 1 JIT tag-query helper test. |
| `linux-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096508218/attempts/1 | 23/23 passed (43 s); 11 JIT + 11 NativeAOT parser tests + 1 JIT tag-query helper test. |
| `linux-musl-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096508218/attempts/1 | 22/22 runtime tests passed (59 s) in `alpine:3.21`; packaged `TreeSitter.DotNet` JIT helper skipped (glibc-only NuGet assets). |
| `linux-musl-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096508218/attempts/1 | 22/22 runtime tests passed (40 s) in `alpine:3.21`; packaged `TreeSitter.DotNet` JIT helper skipped (glibc-only NuGet assets). |
| `osx-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096508218/attempts/1 | 23/23 passed (166 s); 11 JIT + 11 NativeAOT parser tests + 1 JIT tag-query helper test. |
| `osx-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096508218/attempts/1 | 23/23 passed (60 s); 11 JIT + 11 NativeAOT parser tests + 1 JIT tag-query helper test. |
| `win-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096508218/attempts/1 | 23/23 passed (97 s); `/MD` JIT DLL and `/MT` NativeAOT static archive via target VC++ toolset. |
| `win-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096508218/attempts/1 | 23/23 passed (91 s); `/MD` JIT DLL and `/MT` NativeAOT static archive via target VC++ toolset. |

## Measured Artifacts and Size (Linux x64 Release)

| Artifact | Bytes | Notes |
| --- | ---: | --- |
| `Spike.S8.TreeSitter` | 3,989,400 | Stripped NativeAOT executable (core + Bash + PowerShell + stress probe; no sidecar) |
| `Spike.S8.TreeSitter.dbg` | 5,019,824 | Separate native debug symbols |
| `libs8_tree_sitter.so` | 2,564,496 | JIT shared sidecar |
| `libs8_tree_sitter.a` | 2,620,670 | NativeAOT static link archive (not shipped) |
| `Spike.S8.TreeSitter.dll` | 22,528 | JIT managed assembly |

## Verified Behavior

- **UTF-16 range and command projection contract (P05):** `ts_parser_parse_string_encoding` with `TSInputEncodingUTF16LE` produces exact half-open `.NET` string indices (`byteOffset / 2`), including after non-BMP surrogate pairs (`🚀`) matching `string.IndexOf` in both Bash and PowerShell. PowerShell's command projection strips the trailing `command_argument_sep` (`[0,13)` vs raw `[0,14)`) without mutating CST nodes or quoted arguments.
- **Error recovery and missing tokens:** Unclosed quotes return error trees (never null) with `ERROR` nodes in both grammars; unclosed delimiters (`(ls`, `function Foo { "x"`) produce zero-width missing `)` and `}` tokens.
- **Golden symbol inventories:** Complete ABI 15 symbol inventories match the checked-in goldens in both JIT and NativeAOT across all 8 native targets (**280** Bash entries / 236 distinct; **423** PowerShell entries / 417 distinct).
- **Concurrency and native lifetime balance:** 8 synchronized threads performing 8,000 total parses (4,000 per grammar) in both JIT and NativeAOT return `liveBlocks=0` across all five instrumented C translation units after teardown (`dynamicCode=True` under JIT, `dynamicCode=False` under NativeAOT).
- **Packaged JIT tag query helper (P21):** `TreeSitter.DotNet` 1.3.0 `Query.Execute` extracts `definition.function:launch` and `definition.class:Rocket` on all 6 non-musl targets.

## G# Gaps

None. Zero blocking G# toolchain gaps. `@LibraryImport` handled UTF-16 string marshalling, by-value `TSNode`, and by-reference `TSTreeCursor` cleanly with 0 warnings and 0 errors under both JIT and NativeAOT publish. The known G# AOT analyzer limitation documented in [ADR-0001](../../docs/adr/0001-dotnet-11-and-gsharp-toolchain.md) still applies, so AOT compatibility is verified directly via `dotnet publish -p:PublishAot=true`.
