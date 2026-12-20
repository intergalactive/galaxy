# S8 — Bash and PowerShell under NativeAOT

**2026-12-17 UTC · P05, S7 and P21 maintainers · local Linux x64 evidence only**

Use direct bindings to pinned C sources for the shell parser. `TreeSitter.DotNet`
1.3.0 has no PowerShell grammar and no musl builds. Keep it out of the runtime;
its JIT query API did extract the expected JavaScript tags. On Linux x64 all
**23 tests passed**: 11 JIT parser cases, the same 11 against the NativeAOT
executable, and one JIT helper case. No tests were skipped. The other seven
[runner targets](../../ci/runners.md) have not been executed here.

## Package audit

The [NuGet flat-container index](https://api.nuget.org/v3-flatcontainer/treesitter.dotnet/index.json)
ended at `1.3.0` on the inspection date. I downloaded the
[actual nupkg](https://api.nuget.org/v3-flatcontainer/treesitter.dotnet/1.3.0/treesitter.dotnet.1.3.0.nupkg)
(SHA-256 `9d64f6a3d084d2c1c3cbc61a14e7d93e4c4d92604bbf526236d85b8e0b23ccbf`).
The nuspec identifies [binding commit `8cae484`](https://github.com/mariusgreuel/tree-sitter-dotnet-bindings/tree/8cae484bc033dac6e492ed15166877f3d784850f),
MIT, `lib/netstandard2.0/TreeSitter.dll`, no package dependencies.

Counting entries directly under `runtimes/<rid>/native/`, not inferring
compatibility from NuGet's RID fallback graph:

| RID | Native files | Core | Bash | PowerShell | JavaScript |
| --- | ---: | --- | --- | --- | --- |
| `linux-x64` | 28 | yes | yes | no | yes |
| `linux-arm64` | 28 | yes | yes | no | yes |
| `linux-musl-x64` | 0 | no | no | no | no |
| `linux-musl-arm64` | 0 | no | no | no | no |
| `osx-x64` | 26 | yes | yes | no | yes |
| `osx-arm64` | 26 | yes | yes | no | yes |
| `win-x64` | 31 | yes | yes | no | yes |
| `win-arm64` | 31 | yes | yes | no | yes |

The only other directories are `linux-arm`, `linux-x86` and `win-x86`.
No package entry contains `powershell` (case-insensitive). Windows Arm64 is
present: the PE machine field of the core, Bash and JavaScript DLLs is `0xaa64`,
versus `0x8664` on Windows x64. `readelf -d` and `readelf -sW` on the package's
Linux x64 core and JavaScript libraries show `libc.so.6` and `GLIBC_*` symbols.
The [package loader](https://github.com/mariusgreuel/tree-sitter-dotnet-bindings/blob/8cae484bc033dac6e492ed15166877f3d784850f/src/NativeLibrary.cs)
also calls `libdl.so.2` on Linux. The test explicitly skips **only** the
packaged JIT helper on musl; the 22 runtime cases remain enabled there.

For P21 (08 §12.17), [the JIT test](Spike.S8.Tests/TagQueryTests.gs) passed
[symbols.js](Spike.S8.Tests/fixtures/symbols.js) through the packaged JavaScript
parser, then ran [tags.scm](Spike.S8.Tests/fixtures/tags.scm) with
`TreeSitter.Query.Execute`. Grouping captures by match yielded exactly
`definition.function:launch` and `definition.class:Rocket`. This verifies the
query API, not a complete indexer or AOT support for that package.

## Native source pins and build

| Upstream release | Commit | Compiled source | License |
| --- | --- | --- | --- |
| tree-sitter v0.27.3 | [`a1e07467b9bcfffe154936c496450ef0f7c0e80a`](https://github.com/tree-sitter/tree-sitter/tree/a1e07467b9bcfffe154936c496450ef0f7c0e80a/lib) | `lib/src/lib.c` | [MIT, Max Brunsfeld](https://github.com/tree-sitter/tree-sitter/blob/a1e07467b9bcfffe154936c496450ef0f7c0e80a/LICENSE) |
| tree-sitter-bash v0.25.1 | [`a06c2e4415e9bc0346c6b86d401879ffb44058f7`](https://github.com/tree-sitter/tree-sitter-bash/tree/a06c2e4415e9bc0346c6b86d401879ffb44058f7/src) | `src/parser.c`, `src/scanner.c` | [MIT, Max Brunsfeld](https://github.com/tree-sitter/tree-sitter-bash/blob/a06c2e4415e9bc0346c6b86d401879ffb44058f7/LICENSE) |
| tree-sitter-powershell v0.26.6 | [`65ea6919e816a7ac142acec7ee72757f89db8439`](https://github.com/airbus-cert/tree-sitter-powershell/tree/65ea6919e816a7ac142acec7ee72757f89db8439/src) | `src/parser.c`, `src/scanner.c` | [MIT, Airbus CERT](https://github.com/airbus-cert/tree-sitter-powershell/blob/65ea6919e816a7ac142acec7ee72757f89db8439/LICENSE) |

Both generated grammars use ABI 15. [Native.targets](Spike.S8.TreeSitter/native/Native.targets)
downloads commit archives from GitHub codeload into `obj/s8-archives/`,
checks each pinned SHA-256 before extraction, and builds for the host RID.
Initial restore needs NuGet and codeload access; a hash mismatch must be
investigated rather than bypassed. No generator, system tree-sitter package,
or checked-in native binary is needed. The three upstream `LICENSE` files
are copied to `licenses/` beside the output.

| Native host | Tooling | JIT sidecar | NativeAOT link input, not shipped |
| --- | --- | --- | --- |
| Linux glibc/musl, x64/arm64 | [sh, cc, ar](Spike.S8.TreeSitter/native/build.sh), tar | `libs8_tree_sitter.so` | `libs8_tree_sitter.a` |
| macOS x64/arm64 | same, Apple command line tools | `libs8_tree_sitter.dylib` | `libs8_tree_sitter.a` |
| Windows x64/arm64 | [VS C11 tools](Spike.S8.TreeSitter/native/build.cmd), vswhere, tar | `s8_tree_sitter.dll` | `s8_tree_sitter.lib` |

The shared and static build directories are separate. NativeAOT uses
`DirectPInvoke` for `s8_tree_sitter` and `NativeLibrary` for the archive;
the package is referenced only by the test project. On Windows, `vswhere`
selects the latest installation (including previews) with the target VC++
toolset. The NativeAOT archive uses `/MT`; the JIT DLL uses `/MD`.

## P05: range and lifetime contract

[The bindings](Spike.S8.TreeSitter/Native.gs) follow the
[pinned C API](https://github.com/tree-sitter/tree-sitter/blob/a1e07467b9bcfffe154936c496450ef0f7c0e80a/lib/include/tree_sitter/api.h).
`ts_parser_parse_string_encoding` takes a null previous tree, a marshalled
UTF-16 string, `2 * string.Length` bytes and `TSInputEncodingUTF16LE` (1).
All targets are little-endian. [The walker](Spike.S8.TreeSitter/ShellParser.gs)
divides both byte offsets by two; it returns preorder nodes with depth, kind,
named/error/missing/subtree-error flags and half-open .NET string indices.

- `ls && rm x` produces `command` ranges `[0,2)` and `[6,10)`.
- For `Get-ChildItem | Select-Object Name`, raw PowerShell `command` nodes
  cover `[0,14)` and `[16,34)`. The first **includes** a trailing
  [command_argument_sep](https://github.com/airbus-cert/tree-sitter-powershell/blob/65ea6919e816a7ac142acec7ee72757f89db8439/grammar.js#L778-L795).
  The separate command projection excludes that space (`[0,13)`) without
  trimming quoted argument text or changing the CST.
- Both unclosed quotes return error trees, not null: Bash has an `ERROR`
  child and PowerShell an `ERROR` root. `(ls` and `function Foo { "x"`
  produce zero-width missing `)` and `}` tokens respectively. After `🚀`
  the next command starts at `string.IndexOf` in both languages.
- The [Bash](goldens/bash-node-kinds.txt) and
  [PowerShell](goldens/powershell-node-kinds.txt) inventories contain **280**
  and **423** entries (236 and 417 distinct). Each symbol ID contributes
  one line, including anonymous, hidden and repeated names. Sort ordinally
  by raw name, then represent the lone literal space as `\u0020`; use LF.
  Both match an independent walk of the uninstrumented C libraries.

Each grammar owns one lazily allocated parser and its own lock. Independent
trees can be walked outside the lock. `finally` deletes cursors and trees;
the CLI also releases both parsers. In **each** mode, eight synchronized
threads performed 1,000 parses each (4,000 per grammar), checked results and
joined. [Allocation counters](Spike.S8.TreeSitter/native/allocations.c) were
positive before teardown and zero afterwards. The forced include covers the
five C translation units, including Bash's direct `calloc`/`free` calls. This
measures outstanding native blocks, not process RSS or the managed heap.

## S7: measured Linux x64 output and reproduction

Ubuntu 26.04 x64, GCC 15.2.0, .NET SDK 11.0.101, G# SDK 0.6.85, Release:

| Artifact | Bytes | Distribution |
| --- | ---: | --- |
| `Spike.S8.TreeSitter.dll` | 22,528 | JIT managed assembly |
| `libs8_tree_sitter.so` | 2,564,496 | JIT sidecar |
| `libs8_tree_sitter.a` | 2,620,670 | Intermediate only |
| `Spike.S8.TreeSitter` | **3,989,400** | Stripped NativeAOT executable, including core, both grammars and the stress probe |
| `Spike.S8.TreeSitter.dbg` | 5,019,824 | Separate native symbols |

The native publish also produced G# PDB/XML files and license notices. There
was no parser sidecar. `readelf -d` reported only `libm.so.6`, `libc.so.6`
and `ld-linux-x86-64.so.2` as needed libraries. Dynamic code support was
`True` on JIT and `False` on NativeAOT. The binary size is for this spike,
not a marginal size estimate for the product.

The [project](Spike.S8.TreeSitter/Spike.S8.TreeSitter.gsproj) opts into
[product properties](../../Directory.Build.props) before `Sdk.props`.
`@LibraryImport` worked for UTF-16, by-value `TSNode` and by-reference
`TSTreeCursor`; no new G# blocker was found. The [known analyzer gap](../../docs/adr/0001-dotnet-11-and-gsharp-toolchain.md)
still applies: a clean G# build alone does not establish AOT compatibility.
The actual publish had **0 warnings, 0 errors**, including zero `IL2xxx` or
`IL3xxx` diagnostics. The Release solution build and SpikeCheck also passed.

From the [repository root](../../README.md), with the pinned SDK and native
toolchain installed:

```sh
export DOTNET_ROOT="$HOME/.dotnet" PATH="$HOME/.dotnet:$HOME/.local/bin:$PATH"
s=spikes/S8-tree-sitter
p=$s/Spike.S8.TreeSitter
dotnet test "$s/Spike.S8.Tests/Spike.S8.Tests.gsproj" -c Release
dotnet publish "$p/Spike.S8.TreeSitter.gsproj" -c Release -r linux-x64 -p:PublishAot=true
exe=$p/bin/Release/net11.0/linux-x64/publish/Spike.S8.TreeSitter
stat -c '%n %s' "$exe"
readelf -d "$exe" | grep NEEDED
"$exe" parse bash 'ls && rm x'
"$exe" kinds powershell
"$exe" stress
dotnet build Galaxy.slnx -c Release
dotnet run --project tools/Galaxy.SpikeCheck/Galaxy.SpikeCheck.gsproj -c Release --no-build -- \
  --repo-root . --check-workflow .github/workflows/ci.yml --check-workflow .github/workflows/spike.yml
```

The S8 entry in [Toolchain checks](../../.github/workflows/toolchain-checks.yml) invokes the common test
matrix. No CI verdict or hosted-run evidence is claimed.
