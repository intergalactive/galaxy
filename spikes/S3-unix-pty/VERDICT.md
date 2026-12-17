# S3: Unix PTY and Process-Group Teardown

- **Spike:** S3
- **Status:** Four Linux targets passed the earlier CI run. The updated JIT and NativeAOT checks pass locally on Linux x64. Native macOS verification is pending.
- **Scope:** [S3](../../.github/workflows/spike-s3.yml) uses `os_scope: unix` per [ADR-0004](../../docs/adr/0004-ci-minute-discipline-and-pr-gating.md): four Linux and two macOS RIDs. The workflow skips Windows before runner allocation.

## Target Verdicts

| RID | Verdict | CI Run | Notes |
| --- | --- | --- | --- |
| `linux-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50004349522/attempts/1 | Native `ubuntu-24.04` (glibc); JIT + NativeAOT (0 `IL2xxx`/`IL3xxx` warnings) all acceptance checks passed. |
| `linux-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50004349522/attempts/1 | Native `ubuntu-24.04-arm` (glibc); JIT + NativeAOT (0 `IL2xxx`/`IL3xxx` warnings) all acceptance checks passed. |
| `linux-musl-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50004349522/attempts/1 | Native `alpine:3.21` (musl); JIT + NativeAOT (0 `IL2xxx`/`IL3xxx` warnings) all acceptance checks passed, including `PR_SET_CHILD_SUBREAPER` zero-zombie reaping inside Docker. |
| `linux-musl-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50004349522/attempts/1 | Native `alpine:3.21` (musl); JIT + NativeAOT (0 `IL2xxx`/`IL3xxx` warnings) all acceptance checks passed. |
| `osx-x64` | `not-run` | — | The earlier job did not start the suite. Awaiting native verification of the new reader and descriptor cleanup. |
| `osx-arm64` | `not-run` | — | The earlier job was cancelled before completing the suite. Awaiting native verification of the new reader and descriptor cleanup. |
| `win-x64` | `not-run` | — | Excluded by Unix scope; S4 covers Windows ConPTY. |
| `win-arm64` | `not-run` | — | Excluded by Unix scope; S4 covers Windows ConPTY. |

## Spawn Mechanism Per OS and Libc

- **Chosen mechanism (all 6 Unix targets — Linux glibc x64/arm64, Linux musl x64/arm64, macOS x64/arm64):**
  Minimal async-signal-safe C exec shim (`spikes/S3-unix-pty/Spike.S3.UnixPty/native/s3_pty_shim.c`), compiled into a shared library (`libs3_pty_shim.so`/`.dylib`) for JIT builds and archived into `libs3_pty_shim.a` and statically linked into the NativeAOT single-file binary via `<DirectPInvoke Include="s3_pty_shim" />` + `<NativeLibrary>`.
  - The parent makes the master nonblocking and prepares the arguments and `oom_score_adj` ASCII digits before `fork()`.
  - The child calls `setsid()`, opens the slave, acquires it with `TIOCSCTTY`, and duplicates it onto descriptors 0–2. It closes other inherited descriptors except the error pipe, resets signals and the mask, changes directory, applies the Linux OOM adjustment and calls `execve()`.
  - Linux splits `close_range` around the error pipe and falls back to `getdents64` on `/proc/self/fd`. Darwin reads batches from [`proc_pidinfo(PROC_PIDLISTFDS)`](https://github.com/apple-oss-distributions/xnu/blob/main/libsyscall/wrappers/libproc/libproc.c). Both inspect the child's actual descriptors without allocating directory streams or relying on `RLIMIT_NOFILE`; failure to enumerate aborts the spawn.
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
  - Open the slave before setting the size. [Darwin's PTY driver](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/tty_dev.c) returns `ENOTTY` for extended master ioctls before the first slave open, as seen in [the earlier arm64 run](https://github.com/intergalactive/galaxy/actions/runs/50004349522/job/154138069820). The separate `posix_spawn` probe drains its nonblocking master before the final slave close.
  - On `osx-arm64`, variadic `ioctl`, `fcntl`, and `open` pass variadic arguments on the stack (`[sp + 0]`) rather than `x2..x7`; `DarwinPtyNative` pads `x2..x7` with six dummy `nint` arguments so the variadic argument lands at `[sp + 0]`.
- **Container orphan reaping & PID-reuse safety:**
  - Inside `alpine:3.21` containers (`docker run alpine:3.21 sh -eux`), PID 1 does not reap reparented orphans while tests run. Temporarily acquiring Linux `prctl(PR_SET_CHILD_SUBREAPER, 1)` during teardown allows direct `waitpid(descPid, ..., WNOHANG)` reaping so zero zombies remain.
  - Captured descendants store immutable start-time tokens (`/proc/<pid>/stat` field 22 `starttime` on Linux without ever reading `cmdline`; `ps -o lstart=` on macOS) verified before signaling to prevent PID-reuse kills.
  - Both root-based descendant scans hold the same lock as `waitpid` and skip a reaped root so the kernel cannot recycle the original PID during a scan.
- **PTY output lifetime:**
  - A root exit or a quiet `poll()` interval does not imply EOF. A nonblocking read after polling drains queued output, retries `EAGAIN` while the slave remains open, and stops on a zero-byte read, Linux `EIO`, or a drained hangup. See Darwin's [`ptcread`](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/tty_dev.c). The JIT and NativeAOT regression checks capture a marker from a descendant that waits a full second after the shell backgrounds it and exits.
- **.NET `SIGCHLD` coexistence:**
  - Using `waitid(P_PID, childPid, ..., WEXITED | WNOWAIT)` followed by locked `waitpid(childPid, out status, 0)` coexists cleanly with .NET's `Process.Start()` `SIGCHLD` handler under both JIT and NativeAOT, reporting child exit status exactly once.

## G# Gaps

- None.
