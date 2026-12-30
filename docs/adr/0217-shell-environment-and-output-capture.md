# ADR-0217: Bake shell environments from the live process and capture output as sequenced chunks

- **Status:** Accepted
- **Date:** 2026-12-30
- Slice: P03.108

## Context

[ADR-0193](0193-shell-launch-and-session-manager.md) launches a fresh
contained process per shell command, but passed the caller's environment
unchanged and kept only the last ten output lines. 08 §10.4 defines the
shell-safe environment (steps 1 and 3–7 here; the login overlay and askpass
variables come later), and 08 §10.6 defines readers, line commits, the
post-exit drain and the live `tool.shell_output` chunks. 01 §4.4 requires
the environment to come from the process environment current at launch,
never a startup snapshot and never the `env_json` knob overrides.

## Decision

- **Source.** When a shell session record is created, the manager reads the
  live process environment through one sanctioned seam,
  `OperationalKnobEnvironment.ReadChildEnvironment()`. The explicit
  configuration guard allows `Environment.GetEnvironmentVariables()` only
  there. `env_json` overrides live in the fetch-only environment snapshot and
  never reach this path. Later commands on the same shell ID reuse the baked
  environment; a new shell ID reads the process again. Tests inject the source
  through `ShellSessionContext`.
- **Step 1.** Drop entries whose name is empty or contains `=`, or whose name
  or value contains NUL or is not valid UTF-16. On Windows, upper-case names by
  ASCII rules. When several names fold to one key, keep the ordinal-first
  original name and log one warning naming the key.
- **Step 3.** Name matching ignores case: names are equal after ASCII
  upper-casing or, when either is non-ASCII, after Unicode simple
  upper-casing. Remove the canonical secret variables, the
  `secretEnvVarNames` entries, `ELECTRON_RUN_AS_NODE`, an inherited
  `GALAXY_ASKPASS_ENDPOINT`, and the `GALAXY_PROVIDER_`, `OTEL_` and
  `GALAXY_OTEL_` prefixes. Register the values of the canonical secrets, the
  four `GALAXY_PROVIDER_` credentials and the `secretEnvVarNames` entries for
  redaction. GitHub tokens pass through and are registered. The manager holds
  the redaction leases and releases them when it closes.
- **Steps 4–7.** Set `GALAXY_AGENT=1` and `GALAXY_AGENT_SESSION_ID` to the
  owning session's ID, which subagents share. Set `TMPDIR` only when it is
  absent. Append the git hardening entries after any valid inherited
  `GIT_CONFIG_COUNT`, and set the prompt and askpass variables. Remove
  `BASH_ENV` for Bash unless the `non-interactive` profile is selected. Set
  `POWERSHELL_UPDATECHECK=Off` for PowerShell. Append the bundled `rg`
  directory to `PATH` unless `USE_BUILTIN_RIPGREP` is `false`, ignoring
  case. The caller's environment entries then overlay the baked environment.
- **Capture.** Two readers feed raw bytes into one capture per execution. Each
  stream has a streaming UTF-8 decoder that carries incomplete sequences
  across reads, and an ANSI state machine that strips CSI, OSC, DCS, PM and
  APC sequences. `\n`, `\r` and `\r\n` each commit one line ending in `\n`. A
  line commits early at 65,536 characters without splitting a surrogate
  pair. Each committed chunk is redacted, then appended to the in-memory
  buffer, the log file and the recent-line ring, and passed to the chunk
  sink. A forced commit is redacted as a stream that the line's end
  completes: the suffix that could start a registered secret is held back
  until the secret can be masked whole. A forced chunk can therefore be
  shorter than 65,536 characters, and the held text joins the chunk that
  ends the line. A chunk that redacts to nothing is not emitted. The
  sequence number is assigned under the capture lock, so it is
  monotonic across stdout and stderr. The status tail is the last 1,024
  characters of the buffer.
- **Drain.** After exit and tree termination, the readers get a 500 ms
  inactivity grace period that each read resets, bounded by a 10 s ceiling.
  Both timers use the injected clock. At either deadline, the readers are
  cancelled and late faults observed. The execution then completes with its
  exit code. This supersedes the five-second drain and its failed status in
  ADR-0193.
- **Events.** An execution started with a tool call ID publishes each chunk
  as an ephemeral `tool.shell_output` event with that `toolCallId`, the chunk
  text, its `stream` and its `sequence`, labeled with the caller's agent ID.
  Session shells publish through the session's event core. Chunks are queued
  in order under the capture lock and published one at a time, so a slow
  subscriber never blocks the readers. The execution completes only after
  every queued chunk was published. A failed publication logs one warning and
  drops the remaining chunks of that execution.
- **Log.** With `logInteractiveShells`, the capture appends redacted output to
  `<session state>/shell-logs/shell-<id>-<start ms>.log`. The shell ID is
  reduced to `[A-Za-z0-9_-]`. A log that cannot be opened or written logs a
  warning and capture continues.
- **Interim choices,** pending a fuller specification:
  - Case-insensitive name matching applies on every OS, so it can only remove
    more variables.
  - On Unix, a name or value containing U+FFFD counts as non-UTF-8, because
    .NET substitutes it for malformed native bytes.
  - A GitHub token named in `secretEnvVarNames` is removed, not passed.
  - Other `GALAXY_PROVIDER_*` settings are removed but not registered, so
    values such as provider names are not redacted.
  - A non-numeric `GIT_CONFIG_COUNT`, or one above 1,000,000, counts as 0.
  - `core.fsmonitor` is set to an empty value.
  - `TMPDIR` keeps an inherited value, else uses the runtime's temporary
    directory without its trailing separator.
  - The bundled `rg` directory is
    `<runtime>/ripgrep/bin/<platform>-<arch>`, appended only when it exists
    and not when `PATH` already lists it. `USE_BUILTIN_RIPGREP` is read from
    the process knobs.
  - CRLF and lone `\r` are normalized on every OS.
  - The 64 KiB line limit counts UTF-16 code units.
  - A chunk that redacts to nothing is not emitted, so a forced commit can
    be shorter than 64 KiB.
  - A null `logInteractiveShells` or `secretEnvVarNames` counts as omitted.
  - The chunk sink runs under the capture lock and must not block.
  - An execution without a tool call ID publishes no events.
  - Events carry the agent ID that started the execution, since subagents
    share the session's shell manager.
  - After a failed publication, the execution drops its remaining events but
    still buffers and logs its output.

## Alternatives Considered

- **Snapshot the environment at startup.** Rejected: 01 §4.4 requires
  variables set after start to reach later shells.
- **Bake from the `env_json`-overridden view.** Rejected: knob overrides
  configure the runtime, not child processes.
- **Keep failing the execution when the drain times out.** Rejected: a
  background child that holds the pipe is normal, and the exit code is known.
- **Redact each chunk independently.** Rejected: a secret split by a forced
  64 KiB commit would escape redaction.
- **Publish events from the chunk sink directly.** Rejected: the sink runs
  under the capture lock, and publication is asynchronous.

## Consequences

Shells no longer inherit model-provider credentials or telemetry settings, and
their output is redacted before any consumer sees it. The manager now owns
redaction leases for its lifetime. A drain that times out no longer reports a
failure. Clients receive live `tool.shell_output` events for tool-call
executions. The login overlay and askpass variables extend this environment later.
