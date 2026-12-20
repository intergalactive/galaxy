# S4 — Windows ConPTY and Job Objects

**2026-12-17 UTC · Runtime maintainers**

**[Pass on native win-x64 and win-arm64](VERDICT.md).** Both runners passed
21/21 tests, including each Windows scenario under trimmed JIT and NativeAOT.

## Redirected host streams bypassed ConPTY

In the first native run ([x64](https://github.com/intergalactive/galaxy/actions/runs/50096469399/job/154456463017),
[ARM64](https://github.com/intergalactive/galaxy/actions/runs/50096469399/job/154456462813)),
the CLI's **own captured stdout** contained `CMD-S4`, `VISIBLE=0` and
`GRANDCHILD=…;READY`. Only terminal control sequences reached its ConPTY
reader. The child had printed the markers; the issue was routing, not
buffering, early exit or a visible window.

With `bInheritHandles=FALSE` and no explicit standard handles, Windows can
[duplicate the host's redirected handles](https://github.com/microsoft/terminal/discussions/15814#discussioncomment-6684984)
into a console child. [Startup](Spike.S4.ConPtyJob/WindowsStartup.gs) now
sets `STARTF_USESTDHANDLES` with three non-null `INVALID_HANDLE_VALUE`
sentinels, as in [portable-pty](https://github.com/wezterm/wezterm/blob/main/pty/src/win/pseudocon.rs).
This prevents the copies and lets the pseudoconsole supply stdin, stdout and
stderr. Only the piped path substitutes real inheritable handles and sets
`CREATE_NO_WINDOW`.

The [first rerun](https://github.com/intergalactive/galaxy/actions/runs/50107309571)
confirmed working terminal input, stdout and stderr, resize, window and tree
tests on both architectures. The piped handle census then exposed an increase
of exactly 200 handles per 100 launches on each JIT host. ARM64 also failed
the piped context check, before starting that test's terminal session.

With a reused reader, [both handle probes passed](https://github.com/intergalactive/galaxy/actions/runs/50108654122).
The [ARM64 diagnostic](https://github.com/intergalactive/galaxy/actions/runs/50108654122/job/154499471057)
showed that Windows added `PROCESSOR_ARCHITECTURE` to the explicit block
(84 UTF-16 units instead of 55). On ARM64 the probe now supplies
`PROCESSOR_ARCHITECTURE=ARM64` itself and still compares the complete raw
block, including order, casing and both terminating NULs.

## Local evidence

.NET SDK 11.0.101, Release, `linux-x64`. The original solution build and full
link used base `e1602ba`; the S4 tests and build were repeated on `b397b23`:

| Check | Result |
| --- | --- |
| Spike and [solution](../../Galaxy.slnx) builds | 0 warnings, 0 errors |
| [xUnit suite](Spike.S4.Tests/) | 14 passed, 7 Windows-only skipped, 0 failed (21 total) |
| Self-contained trimmed publish and `IlcCompile` | 0 `IL2xxx` / `IL3xxx` diagnostics; linked assembly and native object verified |
| Full `PublishAot=true` with GCC 15.2.0 / BFD | Linked successfully; the executable rejected a Windows scenario on Linux with exit code 2 |
| `galaxy-spikecheck` against the reusable matrix | 0 errors; the S4 caller delegates the matrix to `spike.yml` |

The [ABI tests](Spike.S4.Tests/AbiTests.gs) check every field offset and the
absence of managed references, including the nested job limits and I/O counters.
The six Win64 sizes in bytes are `COORD` 4, `SECURITY_ATTRIBUTES` 24,
`STARTUPINFOW` 104, `STARTUPINFOEXW` 112, `PROCESS_INFORMATION` 24 and
`JOBOBJECT_EXTENDED_LIMIT_INFORMATION` 144. Both the initial and resized
`COORD` values have the by-value bit pattern `(Y << 16) | X` for the tested
positive dimensions. The [portable tests](Spike.S4.Tests/PortableTests.gs)
also compare quoting and environment encoding to the [test harness](../../test/Galaxy.Testing.Common/ChildProcessRunner.gs).

## G# findings

- Inspected method bodies and P/Invoke metadata in the Release assembly.
  Each [bodyless `@LibraryImport`](Spike.S4.ConPtyJob/Native.gs) became a
  managed wrapper calling a private static `<Method>g__PInvoke|0_0` method
  with `PinvokeImpl`, `Winapi` and exact spelling. Of 23 imports, 22 target
  `kernel32.dll` and one targets `user32.dll` (`IsWindowVisible`). Sixteen set
  the last-error flag. `CreatePseudoConsole` takes `Coord` **by value** and
  `IntPtr&` for the output, and returns an HRESULT. `CreateProcessW` takes
  `StartupInfoExW&` and `ProcessInformation&` and preserves `SetLastError`.
  No hand-written native shim or generated C# source was needed.
- [G# SafeHandle subclasses](Spike.S4.ConPtyJob/SafeHandles.gs) compiled
  directly. A counting job subclass observed one release for a valid handle,
  none for invalid handles, and deferred release until the last borrowed
  reference returned. The Linux object contained the job, thread, HPCON,
  attribute list and Unicode buffer `ReleaseHandle` implementations (`nm`).
  Pipes and process handles use the framework's `SafeFileHandle` and
  `SafeProcessHandle`. These checks do not prove Windows OS handle counts.
- The [known analyzer limitation](../../docs/adr/0001-dotnet-11-and-gsharp-toolchain.md)
  still applies. The [project](Spike.S4.ConPtyJob/Spike.S4.ConPtyJob.gsproj)
  enables product rules before importing `Sdk.props`. Evaluated values:
  `IsAotCompatible=true`, `IsTrimmable=true`, trim and AOT analyzers enabled,
  reflection JSON disabled. A successful JIT build is insufficient evidence.
- **SDK target ordering:** direct `-t:IlcCompile` initially omitted `Galaxy.Base`
  from `*.ilc.rsp` and reported that `CheckTaskKill` “will always throw”
  despite exiting successfully. Resolving the publish list after `Compile`
  before ILC restored the reference. `nm` then showed `ManualTimeProvider`
  and `TreeKill.RunAsync` code. The [fixture](Spike.S4.Tests/BuildFixture.gs)
  rejects that diagnostic as well as IL warnings. No additional G# compiler
  blocker was observed.

## Windows checks

The S4 entry in [Toolchain checks](../../.github/workflows/toolchain-checks.yml) uses the shared
[matrix](../../ci/runners.md). Each [Windows test](Spike.S4.Tests/CliTests.gs)
launches both a trimmed self-contained JIT apphost and a `PublishAot=true`
executable on the host RID. The harness checks the reported architecture and
`RuntimeFeature.IsDynamicCodeSupported` mode. It does not AOT-compile xUnit.

- [Both launch paths](Spike.S4.ConPtyJob/WindowsSession.gs) use explicit
  Unicode environment and cwd, assign a suspended process to a kill-on-close
  job, then resume. Only the no-window pipe path inherits a handle list:
  stdin and a shared stdout/stderr writer. ConPTY receives the HPCON directly,
  closes the two parent copies of the console-side endpoints immediately,
  and drains output across [console shutdown](https://learn.microsoft.com/windows/console/creating-a-pseudoconsole-session).
- [Probes](Spike.S4.ConPtyJob/WindowsChecks.gs) require `cmd` echo, PowerShell
  input, stderr, output at 120×40 and 97×31 after resize, and matching cwd and raw UTF-16
  environment via `GetEnvironmentStringsW` in both modes. Input and resize
  travel on separate pipes, so after its 16 KiB write PowerShell polls both
  dimensions every 15 ms for at most five seconds. The context child
  receives `SystemRoot`, two probe variables and, on ARM64, the architecture
  entry described above. The piped child must
  report `GetConsoleWindow() == 0`; a [pseudoconsole](https://learn.microsoft.com/windows/console/getconsolewindow)
  may have a message-only HWND, so its window must not be visible.
- Job closure alone, explicit job termination and `taskkill.exe /PID <pid> /T /F`
  must each stop a live root and grandchild. The [taskkill deadline](Spike.S4.ConPtyJob/TreeKill.gs)
  uses injected time without enabling Release test hooks. The fake runner
  stays live at 4,999 ms and is cancelled and killed at 5,000 ms. The Windows
  probe advances the manual clock with elapsed time and checks both exits
  before closing the job. A separate process warms each path for 40 cycles
  and requires the exact same handle count after 100 cycles **per path**,
  without forced GC. Sequential sessions reuse one dedicated reader thread
  and wait for its EOF signal after console shutdown. The scenario joins it
  on disposal. Only the JIT handle-count probe disables tiered compilation.

## Reproduce from the repository root

```sh
export DOTNET_ROOT="$HOME/.dotnet" PATH="$HOME/.dotnet:$HOME/.local/bin:$PATH"
dotnet build Galaxy.slnx -c Release
dotnet test spikes/S4-conpty-job/Spike.S4.Tests/Spike.S4.Tests.gsproj -c Release
dotnet run --project tools/Galaxy.SpikeCheck/Galaxy.SpikeCheck.gsproj -c Release --no-build -- \
  --repo-root . --check-workflow .github/workflows/spike.yml
```

The test fixture builds fresh, isolated ILLink and ILC artifacts. The additional
Linux link used `dotnet publish` on the CLI project with `-c Release -r linux-x64
--self-contained true -p:PublishAot=true -p:CppCompilerAndLinker=gcc -p:LinkerFlavor=bfd`.
