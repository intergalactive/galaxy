# S3: Unix PTY and Process-Group Teardown

- **Spike:** S3
- **Overall Verdict:** `pass`
- **Evidence (2026-12-17 UTC):** All six native Unix jobs passed JIT and NativeAOT checks at `7572f51`. The [aggregate job](https://github.com/intergalactive/galaxy/actions/runs/50113240472/job/154525904774) flagged the two previously pending macOS verdicts; the table below records all six results from that run.
- **Scope:** [S3](../../.github/workflows/spike-s3.yml) uses `os_scope: unix` per [ADR-0004](../../docs/adr/0004-ci-minute-discipline-and-pr-gating.md): four Linux and two macOS RIDs. The workflow skips Windows before runner allocation.

## Target Verdicts

| RID | Verdict | CI Run | Notes |
| --- | --- | --- | --- |
| `linux-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50113240472/attempts/1 | Native `ubuntu-24.04` (glibc); 22/22 tests passed. |
| `linux-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50113240472/attempts/1 | Native `ubuntu-24.04-arm` (glibc); 22/22 tests passed. |
| `linux-musl-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50113240472/attempts/1 | Native `alpine:3.21` (musl); 22/22 tests passed. |
| `linux-musl-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50113240472/attempts/1 | Native `alpine:3.21` (musl); 22/22 tests passed. |
| `osx-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50113240472/attempts/1 | Native `macos-15-intel`; 20/20 applicable tests passed, two Linux-only checks skipped. |
| `osx-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50113240472/attempts/1 | Native `macos-15`; 20/20 applicable tests passed, two Linux-only checks skipped. |
| `win-x64` | `not-run` | — | Excluded by Unix scope; S4 covers Windows ConPTY. |
| `win-arm64` | `not-run` | — | Excluded by Unix scope; S4 covers Windows ConPTY. |

## Spawn Mechanism Per OS and Libc

- **Chosen mechanism (all 6 Unix targets — Linux glibc x64/arm64, Linux musl x64/arm64, macOS x64/arm64):**
  Minimal async-signal-safe C exec shim (`spikes/S3-unix-pty/Spike.S3.UnixPty/native/s3_pty_shim.c`), compiled into a shared library (`libs3_pty_shim.so`/`.dylib`) for JIT builds and archived into `libs3_pty_shim.a` and statically linked into the NativeAOT single-file binary via `<DirectPInvoke Include="s3_pty_shim" />` + `<NativeLibrary>`.
  - The parent makes the master nonblocking and prepares the arguments and `oom_score_adj` ASCII digits before `fork()`.
  - On Linux the shim first forks a per-session supervisor. It closes the host's descriptors, passes the command PID and (when supported) its close-on-exec pidfd to the host, and reports the wait status over the same socket. The command waits for a permit on the startup-error socket before running setup or `execve`; the host sends it only after receiving ownership. It aborts without executing the command if the supervisor is lost before transfer. The supervisor reaps only the command and its descendants. On macOS the command remains a direct child of the host.
  - By default the child calls `setsid()`, opens the slave, acquires it with `TIOCSCTTY`, and duplicates it onto descriptors 0–2. It closes other inherited descriptors except the startup-error descriptor, resets signals and the mask, changes directory, applies the Linux OOM adjustment and calls `execve()`.
  - Linux splits `close_range` around the startup-error socket and falls back to `getdents64` on `/proc/self/fd`. Darwin reads batches from [`proc_pidinfo(PROC_PIDLISTFDS)`](https://github.com/apple-oss-distributions/xnu/blob/main/libsyscall/wrappers/libproc/libproc.c). Both inspect the child's actual descriptors without allocating directory streams or relying on `RLIMIT_NOFILE`; failure to enumerate aborts the spawn.
  - A close-on-exec socket (Linux) or pipe (macOS) reports exact pre-exec/`execve` `errno` back to the parent without racing against child startup.
- **Why pure `posix_spawn` (`POSIX_SPAWN_SETSID` + `addopen`) was not chosen as the primary mechanism:**
  - On Linux glibc and musl, the empirical diagnostic probe (`--probe-posix-spawn`) confirmed `posix_spawn(POSIX_SPAWN_SETSID + addopen(slave))` acquires `/dev/tty` (`CTTY=YES`), but `posix_spawn` cannot write `/proc/self/oom_score_adj` before `execve()`, introducing a race for short-lived children.
  - On macOS the alternative `POSIX_SPAWN_SETSID` (`0x0400`) probe stalled in [the original run](https://github.com/intergalactive/galaxy/actions/runs/50003301762). JIT and NativeAOT now probe this alternative in separate, time-bounded processes and inspect the controlling terminal via `ps`. The probe drains its nonblocking master **while** waiting for the child, since Darwin may wait for output to drain before completing exit.

## Key Platform & Toolchain Findings

- **G# `@LibraryImport` (ADR-0092) under JIT and NativeAOT:**
  - `Gsharp.NET.Sdk 0.6.85` intentionally excludes `Microsoft.Interop.LibraryImportGenerator.dll` from `gsgen` because `gsc` natively implements `@LibraryImport` end-to-end in `PInvokeBinder`, synthesizing a managed wrapper plus internal `<Method>g__PInvoke|0_0` (`PinvokeImpl`) stub.
  - Verified live under both JIT and NativeAOT (`PublishAot=true`, `GalaxyEnforceProductAnalyzers=true`) with zero `IL2xxx`/`IL3xxx` warnings across `posix_openpt`, `grantpt`, `unlockpt`, `ptsname_r` (Linux), `ptsname` (macOS), `ioctl`, `fcntl`, `open`, `read`, `write`, `close`, `poll`, `kill`, `waitpid`, `waitid`, `prctl`, `realpath` (`StringMarshalling: StringMarshalling.Utf8`), and `s3_pty_spawn` (`DirectPInvoke`).
  - Verified `SetLastError: true` populates `Marshal.GetLastPInvokeError()` accurately under both JIT and NativeAOT (`kill(2147483640, 0)` -> `-1`, `ESRCH = 3`).
  - The JIT and NativeAOT `realpath` check requires a Unicode directory path containing `/./` to resolve to the canonical path; returning the original input fails the check.
- **`TIOCSWINSZ` and Darwin arm64 variadic ABI:**
  - Linux `TIOCSWINSZ` is `0x5414` (`0x5413` is `TIOCGWINSZ`); macOS `TIOCSWINSZ` is `0x80087467` (`0x40087468` is `TIOCGWINSZ`). Pass the Darwin request as `nuint(0x80087467L)` to avoid sign-extending bit 31 to `0xffffffff80087467`, which causes `ENOTTY` even after the slave opens.
  - Open the slave before setting the size. [Darwin's PTY driver](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/tty_dev.c) returns `ENOTTY` for extended master ioctls before the first slave open, as seen in [the earlier arm64 run](https://github.com/intergalactive/galaxy/actions/runs/50004349522/job/154138069820).
  - On `osx-arm64`, variadic `ioctl`, `fcntl`, and `open` pass variadic arguments on the stack (`[sp + 0]`) rather than `x2..x7`; `DarwinPtyNative` pads `x2..x7` with six dummy `nint` arguments so the variadic argument lands at `[sp + 0]`.
- **Container orphan reaping & PID-reuse safety:**
  - Both master (`posix_openpt`) and keep-alive slave (`open`) PTY descriptors are opened with atomic `O_CLOEXEC` (`0x80000` on Linux, `0x01000000` on macOS) and verified with `fcntl(F_GETFD)`, preventing concurrent spawns from inheriting either descriptor.
  - Inside `alpine:3.21` containers (`docker run alpine:3.21 sh -eux`), PID 1 does not reap reparented orphans while tests run. Only the Linux supervisor calls `prctl(PR_SET_CHILD_SUBREAPER, 1)`, so the host's subreaper flag and its unrelated managed child waiters are unaffected.
  - Each refresh indexes one process table for the root, tracked subtrees, surviving session/group members, and children adopted by the private Linux supervisor. Identity tokens are `/proc/<pid>/stat` field 22 on Linux (no `cmdline` access) and XNU `proc_pidinfo(PROC_PIDTBSDINFO)` start seconds and microseconds on macOS. Each parent is checked before and after collecting its children; a child cannot predate its parent.
  - On pidfd-capable Linux, graceful teardown sends `SIGTERM` once via the root's retained pidfd and once per captured descendant identity via [`pidfd_open`](https://man7.org/linux/man-pages/man2/pidfd_open.2.html) + verified `/proc/<pid>/stat` + [`pidfd_send_signal`](https://man7.org/linux/man-pages/man2/pidfd_send_signal.2.html). This includes late members of the original group while the root is still running. It never mixes these sends with a group `SIGTERM`. Without pidfds, teardown makes one group `SIGTERM` attempt and targets the reserved root PID directly if observed outside that group. A snapshot cannot prove who received a group signal, so it never retries the broadcast. The fallback cannot guarantee one graceful delivery per identity across changing membership or deliver graceful signals to all late descendants.
  - On macOS or if Linux pidfds are unavailable, teardown never falls back to signaling an unreserved numeric PID. If any owned descendant outside safe signal coverage still survives past the cleanup deadline, `TeardownAsync` keeps the root reservation intact and throws `PtyCleanupException` instead of silently returning success; `Dispose` always releases the reservation.
  - `waitid(WEXITED | WNOWAIT)` reports the root's exit status without releasing its PID, even if a snapshot finds no descendants. The read-only root PID and PGID identify that reservation until teardown or disposal. Linux reaps exited adoptees both while the root is running and while the root's waitable status is reserved. A stdio-only PTY does not own its host's SID.
  - Teardown confirms a seemingly empty snapshot before releasing ownership. If confirmation finds a live descendant, it resumes graceful discovery without resetting the deadline. After the deadline, forced teardown (or immediate disposal) sends `SIGKILL` to the reserved group and targets the root by pidfd or reserved PID regardless of its observed group. Where pidfds are supported, they also target identity-verified Linux descendants. On Linux, only the supervisor performs numeric sends while it holds the root's waitable identity. The host checks the control socket before and after numeric discovery and monitors it until explicit release. Losing the supervisor before a full status faults exit monitoring without publishing a command exit. Loss after a complete status preserves that status, but teardown still fails. On loss, numeric discovery stops; without pidfds, safe cleanup of an already running command cannot be guaranteed.
- **PTY output lifetime:**
  - A root exit or a quiet `poll()` interval does not imply EOF. A nonblocking read after polling drains queued output, retries `EAGAIN` even on a hangup indication, and stops on a zero-byte read or Linux `EIO`. See Darwin's [`ptcread`](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/tty_dev.c). The JIT and NativeAOT regression checks capture a marker from a descendant that sleeps for a full second before writing.
  - [XNU revokes the controlling terminal on session-leader exit](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/kern_exit.c), including descriptors inherited by descendants. To retain the slave as stdio beyond root exit on Darwin, set `AcquireControllingTerminal=false`. This creates a separate process group in the existing session (`setpgid`) and inherits the parent's open slave without making the root a session leader. The delayed-output check uses that mode on macOS and the normal controlling-terminal mode on Linux. Ctrl-C and teardown checks retain the default on both.
- **.NET `SIGCHLD` coexistence:**
  - The shim decodes platform-specific `siginfo_t` into a wait status while the root is reserved. On macOS, explicit cleanup confirms the tracked set and independently checks the reserved group; a failed check is not evidence that the group is empty. This cannot prove absence of descendants that left observable ownership before discovery. The exit task and `HasExited` are published before the single `OnExit` notification, even with .NET's `Process.Start()` `SIGCHLD` handler active.

## G# Gaps

- None.
