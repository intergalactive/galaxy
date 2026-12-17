# S3: Unix PTY and Process-Group Teardown

- **Spike:** S3
- **Status:** In progress — 4/4 Linux targets passed live in CI (JIT + NativeAOT); macOS fixes committed locally and awaiting CI re-run once org GitHub Actions spending limit is raised.

## Target Verdicts

| RID | Verdict | CI Run | Notes |
| --- | --- | --- | --- |
| `linux-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50004349522/attempts/1 | Native `ubuntu-24.04` (glibc); JIT + NativeAOT (0 `IL2xxx`/`IL3xxx` warnings) all acceptance checks passed. |
| `linux-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50004349522/attempts/1 | Native `ubuntu-24.04-arm` (glibc); JIT + NativeAOT (0 `IL2xxx`/`IL3xxx` warnings) all acceptance checks passed. |
| `linux-musl-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50004349522/attempts/1 | Native `alpine:3.21` (musl); JIT + NativeAOT (0 `IL2xxx`/`IL3xxx` warnings) all acceptance checks passed, including `PR_SET_CHILD_SUBREAPER` zero-zombie reaping inside Docker. |
| `linux-musl-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50004349522/attempts/1 | Native `alpine:3.21` (musl); JIT + NativeAOT (0 `IL2xxx`/`IL3xxx` warnings) all acceptance checks passed. |
| `osx-x64` | `not-run` | — | Run `50004349522` was not started due to org GitHub Actions spending limit; macOS XNU `poll(/dev/ptmx)` EOF drain fix and Darwin fd-close fallback committed and awaiting CI re-run once billing limit is lifted. (Run `50003301762` verified clean NativeAOT build + static link of `libs3_pty_shim.a` with `IsDynamicCodeSupported=False`.) |
| `osx-arm64` | `not-run` | — | Run `50004349522` hung in pre-fix `poll(/dev/ptmx)` EOF loop (XNU `poll()` does not deliver `POLLHUP` on slave close); macOS EOF drain fix committed and awaiting CI re-run once org GitHub Actions spending limit is raised. (Run `50003301762` verified clean NativeAOT build + static link of `libs3_pty_shim.a` with `IsDynamicCodeSupported=False`.) |
| `win-x64` | `not-run` | — | Unix-only spike (Windows ConPTY is covered by S4). Non-OS-gated platform-guard and analyzer metadata tests passed on `windows-2025` while all Unix tests skipped cleanly with `[os-gated:Unix]`/`[os-gated:Linux]`. |
| `win-arm64` | `not-run` | — | Unix-only spike (Windows ConPTY is covered by S4). Non-OS-gated platform-guard and analyzer metadata tests passed on `windows-11-arm` while all Unix tests skipped cleanly with `[os-gated:Unix]`/`[os-gated:Linux]`. |

## Spawn Mechanism Per OS and Libc

- **Chosen mechanism (all 6 Unix targets — Linux glibc x64/arm64, Linux musl x64/arm64, macOS x64/arm64):**
  Minimal async-signal-safe C exec shim (`spikes/S3-unix-pty/Spike.S3.UnixPty/native/s3_pty_shim.c`), compiled into a shared library (`libs3_pty_shim.so`/`.dylib`) for JIT builds and archived into `libs3_pty_shim.a` and statically linked into the NativeAOT single-file binary via `<DirectPInvoke Include="s3_pty_shim" />` + `<NativeLibrary>`.
  - Parent prepares all buffers, `RLIMIT_NOFILE` bound, and `oom_score_adj` ASCII digits before `fork()`.
  - Child executes strictly POSIX async-signal-safe syscalls between `fork()` and `execve()`: `setsid()` -> `open(slave_path, O_RDWR)` -> `ioctl(sfd, TIOCSCTTY, 0)` -> `dup2(sfd, 0/1/2)` -> close extraneous fds (`close_range` on Linux with bounded `RLIMIT_NOFILE` loop fallback used on macOS and older kernels, preserving the close-on-exec error pipe) -> reset signal handlers to `SIG_DFL` and clear signal mask -> `chdir(cwd)` -> Linux `/proc/self/oom_score_adj` write -> `execve(exec_path, argv, envp)`.
  - A close-on-exec pipe reports exact pre-exec/`execve` `errno` back to the parent without racing against child startup.
- **Why pure `posix_spawn` (`POSIX_SPAWN_SETSID` + `addopen`) was not chosen as the primary mechanism:**
  - On Linux glibc and musl, the empirical diagnostic probe (`--probe-posix-spawn`) confirmed `posix_spawn(POSIX_SPAWN_SETSID + addopen(slave))` acquires `/dev/tty` (`CTTY=YES`), but `posix_spawn` cannot write `/proc/self/oom_score_adj` before `execve()`, introducing a race for short-lived children.
  - On macOS, `POSIX_SPAWN_SETSID` (`0x0400`) is a non-standard Darwin SPI flag and `open(slave)` does not issue `TIOCSCTTY`, causing `/dev/tty` access in the child to stop or block (`exit=137` under blocking `waitpid` in run `50003301762`).

## Key Platform & Toolchain Findings

- **G# `@LibraryImport` (ADR-0092) under JIT and NativeAOT:**
  - `Gsharp.NET.Sdk 0.6.85` intentionally excludes `Microsoft.Interop.LibraryImportGenerator.dll` from `gsgen` because `gsc` natively implements `@LibraryImport` end-to-end in `PInvokeBinder`, synthesizing a managed wrapper plus internal `<Method>g__PInvoke|0_0` (`PinvokeImpl`) stub.
  - Verified live under both JIT and NativeAOT (`PublishAot=true`, `GalaxyEnforceProductAnalyzers=true`) with zero `IL2xxx`/`IL3xxx` warnings across `posix_openpt`, `grantpt`, `unlockpt`, `ptsname_r` (Linux), `ptsname` (macOS), `ioctl`, `fcntl`, `open`, `read`, `write`, `close`, `poll`, `kill`, `waitpid`, `waitid`, `prctl`, `realpath` (`StringMarshalling: StringMarshalling.Utf8`), and `s3_pty_spawn` (`DirectPInvoke`).
  - Verified `SetLastError: true` populates `Marshal.GetLastPInvokeError()` accurately under both JIT and NativeAOT (`kill(2147483640, 0)` -> `-1`, `ESRCH = 3`).
- **`TIOCSWINSZ` and Darwin arm64 variadic ABI:**
  - Linux `TIOCSWINSZ` is `0x5414` (`0x5413` is `TIOCGWINSZ`); macOS `TIOCSWINSZ` is `0x80087467` (`0x40087468` is `TIOCGWINSZ`).
  - On `osx-arm64`, variadic `ioctl`, `fcntl`, and `open` pass variadic arguments on the stack (`[sp + 0]`) rather than `x2..x7`; `DarwinPtyNative` pads `x2..x7` with six dummy `nint` arguments so the variadic argument lands at `[sp + 0]`.
- **Container orphan reaping & PID-reuse safety:**
  - Inside `alpine:3.21` containers (`docker run alpine:3.21 sh -eux`), PID 1 does not reap reparented orphans while tests run. Temporarily acquiring Linux `prctl(PR_SET_CHILD_SUBREAPER, 1)` during teardown allows direct `waitpid(descPid, ..., WNOHANG)` reaping so zero zombies remain.
  - Captured descendants store immutable start-time tokens (`/proc/<pid>/stat` field 22 `starttime` on Linux without ever reading `cmdline`; `ps -o lstart=` on macOS) verified before signaling to prevent PID-reuse kills.
- **macOS XNU `poll(/dev/ptmx)` EOF behavior:**
  - On macOS, `poll()` on a PTY master fd does not reliably signal `POLLHUP` when all slave descriptors close, returning `0` indefinitely. `PumpMasterOutputLoop` detects `childReapedAndSlaveClosed` and exits cleanly after two consecutive idle 50 ms polls (100 ms quiet drain), while decoding master chunks with a persistent `UTF8Encoding` `Decoder` flushed on EOF.
- **.NET `SIGCHLD` coexistence:**
  - Using `waitid(P_PID, childPid, ..., WEXITED | WNOWAIT)` followed by locked `waitpid(childPid, out status, 0)` coexists cleanly with .NET's `Process.Start()` `SIGCHLD` handler under both JIT and NativeAOT, reporting child exit status exactly once.

## G# Gaps

- None.
