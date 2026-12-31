# ADR-0193: Launch fresh contained processes for session shells

- **Status:** Accepted; superseded in part by [ADR-0217](0217-shell-environment-and-output-capture.md)
- **Date:** 2026-12-29

## Context

A shell ID identifies a session-local record, not a persistent interpreter.
Reusing the ID should keep its working directory, environment, and flags
without retaining process state or letting an old stop request end a newer
execution.

## Decision

- The owning session holds the manager; runtime child sessions share it and
  do not close it. A shell record allows one active execution. Each command
  gets a new execution ID and process. Stops address the shell and execution
  together. Closing the owner rejects new starts and waits for active
  executions to clean up. A stop before launch publication cancels the start
  and cleans up any handle returned by a late launch. Unconfirmed cleanup
  fails stop and close, blocks reuse of the record, and retains router
  ownership for shutdown; a second disposal call is not proof of cleanup.
  After normal process exit and tree termination, allow up to five seconds
  for buffered output to drain, following the [SDK exit-drain policy](0057-sdk-start-and-force-stop.md).
  If the drain times out, fail the execution while preserving its exit
  code, dispose the process, and observe late reader faults without waiting
  again. Stop and close can interrupt the drain immediately.
  ADR-0217 replaces this drain with a 500 ms grace and a 10 s ceiling that
  complete with the exit code.
  An interrupted execution waits for process disposal, but does not wait
  again for output readers: they can remain pending even after successful
  disposal. The manager observes late reader faults and reports any
  disposal failure. The last 100 shutdowns record the
  terminal reason, exit code when known, and a digest rather than the command text.
- Launch commands through the bound workspace execution target and its
  existing containment. This layer does not grant tool permissions.
  Nonterminal shell input is the null device. On Unix, the shell starts a
  new session; on Linux, its supervisor raises the inherited OOM score.
  On Windows, job assignment precedes thread resumption.
- Resolve Bash from an absolute process override executable by the effective
  runtime identity, then known system locations. Skip interactive startup
  files. The explicit `non-interactive` profile permits `BASH_ENV` from the
  supplied environment; the default
  `none` profile removes it.
- Support PowerShell 7.x only, as decided in intergalactive/galaxy#687.
  Windows PowerShell 5.1, other shells and later majors are never fallbacks.
  Resolve `pwsh` (`pwsh.exe` on Windows) and, before any user command runs,
  probe it on the execution target that will launch the shell. Search only
  fully qualified directories on the target's launch `PATH`, in order, and
  select the first executable. Do not search the cwd or guessed install
  locations. Locally, use the runtime host's current `PATH`. The probe
  must exit with status zero and print exactly a numeric major of 7 and
  `$PSHOME`. Cache only verified results, keyed by target and resolved
  executable; failures are always probed again. Bound the launch probe at
  40 seconds and the optional prewarm at 5 seconds. A failed or disabled
  prewarm never skips launch validation. A missing executable, failed or
  timed-out probe, unparseable output or a major other than 7 fails the
  shell operation with S08-180. If a probe's cleanup cannot be confirmed,
  that failure propagates instead of S08-180, and the shell does not launch.
  The wrapper sets UTF-8 console output, uses plain output when `PSStyle` is
  available, and receives the script as encoded data so PowerShell parses
  its original text only once. It maps the exit status after its `try`
  block, so a successful pipeline finishes normally. A failed pipeline or
  terminating error exits with a nonzero `$LASTEXITCODE` when one is set,
  and otherwise with status 1.
- As resolved in intergalactive/galaxy#749, a Windows host schedules its
  optional 5-second prewarm on the local execution target. It uses the
  runtime base directory and the same restricted `PATH` and `SystemRoot`
  environment as local launch verification. Startup does not wait for or
  require success; shutdown cancels and joins the server's prewarm.
  The standalone host starts prewarm after opening its stdio connection
  (without waiting for a `connect` request) or after publishing TCP
  readiness. A failed TCP bind therefore never has to drain a probe
  before reporting startup failure.
  On Windows the supervisor inherits no handles, and the probe child
  inherits only NUL stdin and its dedicated stdout and stderr pipes.
  `--no-eager-powershell-resolution` and host-options bit 1 (value 2)
  independently disable the prewarm, not launch verification.
- S08-181 through S08-184 catalog invalid shell options, busy shells,
  missing working directories, and missing Bash, respectively.
- Follow-ups outside this slice: apply the same PowerShell 7 requirement to
  Galaxy-selected PowerShell hooks and the Windows `pwsh.exe` helper for
  WSL clipboard paste (unavailable when it cannot be verified), and remove
  the legacy PowerShell guidance variant from the system prompt and tool
  descriptions. Nested-command analysis keeps recognizing legacy executable
  names; recognizing a command does not select it as a supported shell.
- Validate both flag arrays, including any array shadowed by tool flags.
  The only optional flags are Bash `-f` and PowerShell `-NoLogo`. An empty
  array is an explicit override. The options retain the experimental wire
  opt-in. Create and warm resume validate options before publication; an
  accepted warm resume changes defaults for new records without rewriting
  existing records.

## Consequences

This adds launch and execution lifecycle support, not a new shell RPC or a
permission bypass. Full environment construction, output capture, and
user-facing shell operations build on the manager separately.

Existing execution-target callers keep the general spawn constructor. An
internal factory marks shell requests, and targets that cannot report a
process ID continue to return no PID.
