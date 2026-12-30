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
  redaction. GitHub tokens pass through and are registered. A value that
  contains `\r` is also registered in its LF form, with `\r\n` and lone `\r`
  replaced by `\n`. The manager holds the redaction leases and releases them
  when it closes.
- **Steps 4–7.** Set `GALAXY_AGENT=1` and `GALAXY_AGENT_SESSION_ID` to the
  owning root session's ID, which subagents that share the manager also get.
  Keep a usable inherited `TMPDIR`, else set the runtime's temporary
  directory. Append the git hardening entries after any accepted inherited
  `GIT_CONFIG_COUNT`, and set the prompt and askpass variables. Remove
  `BASH_ENV` for Bash unless the `non-interactive` profile is selected. Set
  `POWERSHELL_UPDATECHECK=Off` for PowerShell. Append the bundled `rg`
  directory to `PATH` unless `USE_BUILTIN_RIPGREP` is `false`, ignoring
  case. The caller's environment entries then overlay the baked environment.
- **Capture.** Two readers feed raw bytes into one capture per execution. Each
  stream has a streaming UTF-8 decoder that carries incomplete sequences
  across reads, and an ANSI state machine that strips CSI, OSC, DCS, PM and
  APC sequences. The stripped text, with its raw `\r` and `\n`, then passes
  through one streaming redactor per stream that lives for the whole
  execution. It masks registered secrets and holds back any suffix that could
  start one, across reads and line ends, until the secret can be masked whole
  or ruled out; the end of the stream flushes it. Only then are `\n`, `\r`
  and `\r\n` each committed as one line ending in `\n`, so a secret that
  spans lines, or contains `\r\n`, is matched before normalization. A line
  commits early before it would pass 65,536 UTF-8 bytes, so a forced commit
  never splits a scalar.
  Each committed chunk is also scanned for the token patterns, then appended
  to the in-memory buffer, the log file and the recent-line ring, and passed
  to the chunk sink. A chunk that redacts to nothing is not emitted. The
  sequence number is assigned under the capture lock, so it is
  monotonic across stdout and stderr. The status tail is the last 1,024
  characters of the buffer.
- **Drain.** After exit and tree termination, the readers get a 500 ms
  inactivity grace period that each read resets, bounded by a 10 s ceiling.
  Both timers use the injected clock. At either deadline, the readers are
  cancelled, late faults are observed, and one warning says the output may be
  incomplete. The execution then completes with its known exit code; the
  cutoff alone is not a failure, while supervision and cleanup failures still
  surface. This supersedes the five-second drain and its failed status in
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
  reduced to `[A-Za-z0-9_-]`. The directory is created private (0700 on Unix)
  and refused when it is a link; the file is opened without following links,
  created 0600 on Unix, through the same helpers as the process logs. A log
  that cannot be opened or written logs a warning and capture continues.
- **Owner decisions (#771).** The first draft made these interim choices;
  they are now decided:
  1. Blocked names match case-insensitively on every OS, including Unicode
     simple upper-casing, so matching can only remove more. A surviving Unix
     entry keeps its own spelling.
  2. On Unix, an entry whose decoded name or value contains U+FFFD is dropped
     whole, even when the character was literal, because .NET substitutes it
     for malformed native bytes.
  3. A GitHub token named in `secretEnvVarNames` is removed, not passed. Its
     value is registered for redaction either way.
  4. Every `GALAXY_PROVIDER_*` entry is removed. Only the provider secrets of
     09 §18.1 (`GALAXY_PROVIDER_API_KEY`, `GALAXY_PROVIDER_API_KEY_COMMAND`,
     `GALAXY_PROVIDER_BEARER_TOKEN`, `GALAXY_PROVIDER_HEADERS`) are
     registered; settings such as provider names are not.
  5. An inherited `GIT_CONFIG_COUNT` is accepted only when it is ASCII decimal
     digits with a value from 0 to 1,000,000; otherwise the hardening entries
     start at 0.
  6. `core.fsmonitor` is set to the empty value with the other hardening
     entries.
  7. A usable inherited `TMPDIR` is a non-blank absolute path in the target's
     syntax (`/…` on Unix; `X:\…` or `\\…` on Windows). Any other value is
     replaced by the runtime's temporary directory with trailing separators
     trimmed, never shortening a root such as `/` or `C:\`. A `TMPDIR` that
     `secretEnvVarNames` removed is never set again.
  8. The `rg` directory is `ripgrep/bin/<platform>-<arch>` under the bundle
     root. No `--bundled-binary-root` can be selected yet, so the root is the
     directory of the runtime library (01 §11.2); a library without a file
     location has none. The directory is appended only when it exists, when
     `USE_BUILTIN_RIPGREP` (a process knob) is not `false`, and when `PATH`
     does not already list it. Entries compare as the target's lookup does:
     case-insensitively and unquoted on Windows, exactly on Unix, ignoring
     trailing separators. A `PATH`-only install adds no entry.
  9. `GALAXY_AGENT_SESSION_ID` is the root session's ID, for subagents too.
  10. CRLF and lone `\r` become `\n` on every OS, after redaction. A CRLF
      split across reads counts once.
  11. The 64 KiB limit is 65,536 UTF-8 bytes of normalized text per stream.
      Partial UTF-8 sequences wait for the next read.
  12. Possible secret prefixes are held across reads, lines and forced
      commits. A forced commit can be shorter than 64 KiB, and an empty chunk
      is never emitted.
  13. A null `logInteractiveShells` or `secretEnvVarNames` means the same as
      omitting it.
  14. The drain keeps the 500 ms grace and the 10 s ceiling above.
  15. An execution without a tool call ID publishes no events.
  16. Events carry the starting agent's ID, not the manager owner's, with one
      sequence across both streams of each execution.
  17. After a failed publication, the execution drops its remaining events
      and warns once, but still buffers and logs its output. Other executions
      are not affected.
- **Remaining interim choices,** pending a fuller specification:
  - Token patterns are scanned per committed chunk, so a token split by a
    forced 64 KiB commit can escape the pattern scan. Registered secrets are
    held across every split.
  - A value that contains `\r` also registers its LF form, but only for
    secrets the manager registers.
  - The log uses the process-log privacy pattern: on Windows it inherits the
    state directory's ACL. A missing session state directory is not created;
    the log logs a warning instead.
  - The chunk sink runs under the capture lock and must not block.

## Alternatives Considered

- **Snapshot the environment at startup.** Rejected: 01 §4.4 requires
  variables set after start to reach later shells.
- **Bake from the `env_json`-overridden view.** Rejected: knob overrides
  configure the runtime, not child processes.
- **Keep failing the execution when the drain times out.** Rejected: a
  background child that holds the pipe is normal, and the exit code is known.
- **Redact each line or chunk independently.** Rejected: a secret split by a
  forced 64 KiB commit, or one that contains a line end, would escape
  redaction.
- **Publish events from the chunk sink directly.** Rejected: the sink runs
  under the capture lock, and publication is asynchronous.

## Consequences

Shells no longer inherit model-provider credentials or telemetry settings, and
their output is redacted before any consumer sees it. The manager now owns
redaction leases for its lifetime. A drain that times out no longer reports a
failure. Clients receive live `tool.shell_output` events for tool-call
executions. The login overlay and askpass variables extend this environment later.
