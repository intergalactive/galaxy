# ADR-0217: Bake shell environments from the live process and capture output as sequenced chunks

- **Status:** Accepted
- **Date:** 2026-12-30
- Slice: P03.108

## Context

[ADR-0193](0193-shell-launch-and-session-manager.md) launches a fresh
contained process per shell command, but passed the caller's environment
unchanged and kept only the last ten output lines. This slice bakes a
shell-safe environment at launch and captures redacted, sequenced output.
The login overlay and askpass variables come later.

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
  redaction. GitHub tokens pass through unless explicitly blocked, and are
  registered either way. The manager holds the redaction leases and
  releases them when it closes.
- **Steps 4–7.** Set `GALAXY_AGENT=1` and `GALAXY_AGENT_SESSION_ID` to the
  owning root session's ID, which subagents that share the manager also get.
  Keep a usable inherited `TMPDIR`, else set the runtime's temporary
  directory. Append the git hardening entries after any accepted inherited
  `GIT_CONFIG_COUNT`, and set the prompt and askpass variables. Remove
  `BASH_ENV` for Bash unless the `non-interactive` profile is selected. Set
  `POWERSHELL_UPDATECHECK=Off` for PowerShell. Append the bundled `rg`
  directory to `PATH` unless `USE_BUILTIN_RIPGREP` is `false`, ignoring
  case. The caller's environment entries then overlay the baked environment
  without bypassing secret filtering or replacing the root session ID.
- **Capture.** Two readers feed raw bytes into one capture per execution. Each
  stream has a streaming UTF-8 decoder that carries incomplete sequences
  across reads, and an ANSI state machine that strips CSI, OSC, DCS, PM and
  APC sequences. The stripped text normalizes `\r` and `\r\n` to `\n`
  before counting UTF-8 bytes. `\r\n` split across reads is one newline.
  A line commits before it would pass 65,536 UTF-8 bytes, at a complete
  scalar boundary. Each stream has a redactor for the whole execution.
  The matcher recognizes registered values in both original and LF forms
  and runs token-pattern matching in the same streaming pass. It holds
  unresolved matches across reads and size commits, including registered
  matches that span line endings. EOF flushes the redactor; a drain cutoff
  discards any still-ambiguous suffix instead. The live chunk sink and
  recent-line ring use the per-stream redaction. A second streaming pass
  scans the merged text before it reaches the in-memory buffer or log,
  so joining chunks from different streams cannot reconstruct a secret.
  That pass finishes only after both streams are processed and discards
  unresolved matches at cutoff. A chunk that redacts to nothing is not
  emitted. The sequence number is assigned under the capture lock, so it is
  monotonic across stdout and stderr. The status tail is the last 1,024
  characters of the buffer.
- **Drain.** After exit, alongside tree termination, the readers get a 500 ms
  inactivity grace period that each read resets, bounded by a 10 s ceiling.
  Both timers use the injected clock. A queued grace callback rechecks
  monotonic inactivity before cutting off the readers; the ceiling runs
  independently. At either deadline, the readers are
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
  every queued publication receipt has settled. A failed publication logs one warning and
  drops the remaining live chunks of that execution without stopping capture
  or changing the host's delivery rules.
- **Log.** With `logInteractiveShells`, the capture writes redacted output to
  `<session state>/shell-logs/shell-<id>-<start ms>.log`. The shell ID is
  reduced to `[A-Za-z0-9_-]`. The session lifecycle provisions local session
  state before the first log is opened. The log directory and files are
  private (0700 and 0600 on Unix; protected owner-only ACLs on Windows).
  Existing log directories must be owned by the runtime user and pass the
  platform's privacy check. Files are created exclusively, without following
  links. An open failure warns
  without stopping capture; a write failure disables that log.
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
  4. Every `GALAXY_PROVIDER_*` entry is removed. Only the provider secrets
     (`GALAXY_PROVIDER_API_KEY`, `GALAXY_PROVIDER_API_KEY_COMMAND`,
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
     root. Startup validates an explicit `--bundled-binary-root` and its
     search binaries, and that root takes precedence. Without an explicit
     root, use the directory containing the loaded runtime library; a
     library without a file location has no bundle root. Append the directory only when it exists, when
     `USE_BUILTIN_RIPGREP` (a process knob) is not `false`, and when `PATH`
     does not already list it. Entries compare as the target's lookup does:
     case-insensitively and unquoted on Windows, exactly on Unix, ignoring
     trailing directory separators. Appending preserves even a trailing
     empty Unix `PATH` entry. A `PATH`-only install adds no entry.
  9. `GALAXY_AGENT_SESSION_ID` is the root session's ID, for subagents too.
  10. CRLF and lone `\r` become `\n` on every OS. A CRLF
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
- **Boundaries.** Heuristic token scanning is per committed chunk;
  registered-secret matching is streaming. The log does not create missing
  session state roots. The chunk sink runs under the capture lock and must
  not block.

## Alternatives Considered

- **Snapshot the environment at startup.** Rejected: variables set after
  start must reach later shells.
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
