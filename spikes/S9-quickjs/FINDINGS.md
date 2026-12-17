# S9 — Embedded QuickJS under NativeAOT

**Local result for S7, 2026-12-17:** Linux x64 passed **22/22** xUnit 2 cases:
eleven against the JIT executable and eleven against the statically linked
NativeAOT executable. Both Release builds completed without warnings, including
IL2xxx/IL3xxx. The [eight-target CI verdict](VERDICT.md) covers the original
20 cases, before the embedded-NUL regression test was added.

## Distribution and size

Pin: [QuickJS-NG v0.18.0](https://github.com/quickjs-ng/quickjs/tree/d7215b0ad3fc2c562e8317fd9bca058fd4863804),
commit `d7215b0ad3fc2c562e8317fd9bca058fd4863804`,
[source ZIP](https://codeload.github.com/quickjs-ng/quickjs/zip/refs/tags/v0.18.0)
SHA-256 `f640eeed1c91ceee5c26e6d0b939765c906ef46936db2956b169aff5c3726b7e`.
[QuickJs.targets](native/QuickJs.targets) downloads and verifies the ZIP,
extracts core sources and headers under the RID's intermediate directory, then
compiles the engine and [C shim](native/s9_quickjs_shim.c) directly with `cc`
and `ar` (Linux/macOS) or [MSVC](native/build-windows.cmd) (Windows). Use a
matching native SDK host, not a cross-publish. No CMake or prebuilt engine.
The [upstream notice](native/UPSTREAM.md) ships as `QuickJS-NOTICE.md`.

The Windows script selects Visual Studio by target toolset, prefers the native
ARM64 compiler host when installed and otherwise uses the x64 host. It keeps
the intermediate directory as the working directory and uses `/MT` objects
for both the NativeAOT archive and the JIT DLL.

JIT loads `libs9_quickjs.so`, `libs9_quickjs.dylib`, or `s9_quickjs.dll`.
NativeAOT uses `DirectPInvoke` and `NativeLibrary` with `libs9_quickjs.a` or
`s9_quickjs.lib`. Linux `readelf -d` showed only `libm.so.6`, `libc.so.6` and
`ld-linux-x86-64.so.2` as needed libraries; the executable ran without a
QuickJS sidecar. This is static **engine** linkage, not a static libc build.

| Linux x64 Release NativeAOT | Executable (bytes) | Engine sidecar (bytes) | Combined code (bytes) | Entire publish directory (bytes) |
| --- | ---: | ---: | ---: | ---: |
| Default, static engine | 3,082,440 | 0 | 3,082,440 | 7,192,181 |
| Same host, `S9DynamicAot=true` control | 1,972,760 | 1,214,112 | 3,186,872 | 7,121,157 |

**S7 delta:** static linkage added 1,109,680 bytes to the executable but
removed the shared library, saving 104,432 bytes of deployed code. This
isolates linkage cost, not the cost of all managed host features. The directory
totals include debug symbols, XML documentation and the notice; do not use
those totals for executable-size budgeting.

## Execution and limits

- [Interpreter.gs](Spike.S9.QuickJs/Interpreter.gs) creates one dedicated
  8 MiB thread per evaluation. It owns runtime, context, all `JSValue`s and
  teardown. No JS value layout crosses the [ABI](Spike.S9.QuickJs/Native.gs).
  The shim returns the UTF-8 byte count from `JS_ToCStringLen` alongside the
  pointer for diagnostics and JSON results, so embedded NULs do not truncate
  the decoded text.
- `host.call` creates a real Promise. A Cdecl callback copies the request to
  .NET. Once `JS_ExecutePendingJob` finds no runnable jobs, a different .NET
  thread handles the request. Only the interpreter thread calls the stored
  resolve/reject function and resumes the pump. This spike services requests
  in FIFO order, not concurrently. It caps outstanding calls at 32, names at
  256 UTF-8 bytes and each JSON request at 1 MiB. A pending root with neither
  jobs nor host requests fails rather than hanging.
- Host rejection defines a non-enumerable own `message` property, matching
  [QuickJS's Error constructor](https://github.com/quickjs-ng/quickjs/blob/d7215b0ad3fc2c562e8317fd9bca058fd4863804/quickjs.c#L42865-L42870).
  Both hosts preserved the exact message with a frozen `Error.prototype`
  and bypassed an inherited `message` setter.
- The general preset sets a 64 MiB JS heap, 1 MiB JS stack and 1 s active
  budget. [The driver](Spike.S9.QuickJs/Program.gs) defaults to system time.
  `--manual POLL_MS WAIT_MS` injects `Galaxy.Base.Time.ManualTimeProvider`
  directly, without enabling Release test hooks. Each interrupt poll advances
  `POLL_MS`; the host worker advances `WAIT_MS` while JS is suspended. The
  interrupt callback and the pump check cumulative active time across turns.
  With 400 ms polls and a 2,000 ms wait, echo completed at **400 ms active /
  2,400 ms elapsed**. A busy loop after that wait failed at **1,200 ms active /
  3,200 ms elapsed**. A busy loop alone failed at 1,200 ms. Interrupts are
  cooperative, not a preemptive wall-clock or process-memory limit.
- The heap overrun raised `InternalError: out of memory`. QuickJS-NG's
  [stack check](https://github.com/quickjs-ng/quickjs/blob/d7215b0ad3fc2c562e8317fd9bca058fd4863804/quickjs.c#L8576-L8579)
  raises `RangeError: Maximum call stack size exceeded`; the host reports
  `InternalError: stack overflow` with that original diagnostic. Fresh
  evaluations in the same process succeeded after each failure.
- [sandbox.js](Spike.S9.QuickJs/sandbox.js) removes `Math.random`, `performance`,
  `Atomics` and `SharedArrayBuffer`. `Date.now()` and zero-argument `new Date()`
  use the start timestamp, including after a host wait. Explicit date arguments
  still work. There is no CLI, `quickjs-libc`, timer, network, filesystem or
  module loader: `import("x")` rejects. This is not an OS isolation boundary.
- PAC (13 §6.3 item 6) uses 16 MiB heap, 256 KiB stack and 5 s active time,
  without `host.call`. `isPlainHostName`, `dnsDomainIs` and `shExpMatch`
  (`*` and `?`) need no DNS or network access. Tests returned
  `PROXY proxy.corp:8080` and `DIRECT`, rejected heap/stack overruns, and
  interrupted an infinite `FindProxyForURL` at 5,000 ms.

**G# interop finding:** SDK 0.6.85 rejected an implicit `&Method` conversion
to an `unmanaged[Cdecl]` parameter (GS0154/GS0156). Passing `nint(&Method)`
through `@DllImport` worked in JIT and AOT with `@UnmanagedCallersOnly`
and `CallConvCdecl` on both callbacks. Keep the signatures synchronized with
the C typedefs; the integer conversion loses compile-time signature checking.

## Reproduction

Tested on Ubuntu 26.04.1 x86-64, glibc 2.43, GCC 15.2.0, .NET SDK 11.0.101.
The [xUnit fixture](Spike.S9.Tests/S9BuildFixture.gs) publishes both hosts,
checks the expected files and runs each [scenario](Spike.S9.Tests/SpikeS9Tests.gs)
out of process with a 30 s watchdog. xUnit itself runs on the JIT.

```bash
export DOTNET_ROOT="$HOME/.dotnet" PATH="$HOME/.dotnet:$HOME/.local/bin:$PATH"
dotnet test spikes/S9-quickjs/Spike.S9.Tests/Spike.S9.Tests.gsproj -c Release
dotnet build Galaxy.slnx -c Release
dotnet run --project tools/Galaxy.SpikeCheck/Galaxy.SpikeCheck.gsproj -c Release --no-build -- \
  --repo-root . --check-workflow .github/workflows/spike.yml

project=spikes/S9-quickjs/Spike.S9.QuickJs
for mode in static dynamic; do
  build="$PWD/$project/obj/measure-$mode"
  dotnet publish "$project/Spike.S9.QuickJs.gsproj" -c Release -r linux-x64 \
    -p:PublishAot=true -p:S9DynamicAot="$([ "$mode" = dynamic ] && echo true || echo false)" \
    -p:UseArtifactsOutput=true -p:ArtifactsPath="$build" -warnaserror -o "$build/publish"
  stat -c '%s %n' "$build/publish/"*
done
readelf -d "$project/obj/measure-static/publish/Spike.S9.QuickJs" | grep NEEDED
```

## QuickJS-NG MIT license

```text
The MIT License (MIT)

Copyright (c) 2017-2026 Fabrice Bellard
Copyright (c) 2017-2024 Charlie Gordon
Copyright (c) 2023-2026 Ben Noordhuis
Copyright (c) 2023-2026 Saúl Ibarra Corretgé

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```
