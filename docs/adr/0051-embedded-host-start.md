# ADR-0051: Embedded host start and launch validation

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

The in-process host must finish launch validation before starting runtime work.
It uses the same launch rules as the executable but not the executable's
transport switches or process lifecycle.

## Decision

[ADR-0084](0084-explicit-session-provider-context.md) supersedes the
bulk environment capture and inherited-name collision handling below.
[ADR-0116](0116-embedded-process-containment-helper.md) adds an embedded
containment helper check before a server can start.

- `RuntimeHost.HostStartWithOptions` accepts UTF-8 JSON bytes and returns a
  server ID, or zero. Null argv and environment inputs mean empty inputs.
  Malformed input and unknown option bits fail before startup. The embedded
  argv parser ignores unknown arguments, including a leading executable path.
  The executable still rejects unknown switches. Both use the same path,
  configuration, and value validation in the same order. The embedded host
  wraps the catalog reason in S01-026; the executable keeps its own prefix.
- The caller joins one runtime-owned thread without holding a registry or
  session lock. If interrupted, the caller keeps joining, returns the worker's
  actual result, and restores the pending interrupt. The thread captures the
  environment, stages logging and constructs the standalone-host engine.
  The environment and launch settings,
  UUID v4 instance identity, and host and server IDs are installed before the
  engine is visible in the process tables. Construction failure publishes no
  server. This exposes one reviewed startup operation, not the scope tables.
- This startup snapshot is a narrow exception to
  [ADR-0028](0028-environment-knob-registry.md)'s bulk-read prohibition; the
  architecture check permits only the snapshot's direct call. It confers no
  new environment-based configuration. On Windows, reject non-ASCII override
  names and override key collisions, uppercase only ASCII letters in names,
  and select the ordinal-first process spelling while
  offering one redacted stderr warning per duplicate key without values
  to the bounded sink. This bypasses the runtime log ceiling and does not
  wait for the writer. Invalid entries are discarded; no variable is copied
  to another name.
- The launcher creates the data directory. Session state and disposable caches
  resolve to `session-state` and `cache` beneath it regardless of the host
  environment or session storage provider. Startup creates neither path.
  Offline configuration is engine-local and immutable. DNS names are converted
  to lower-case IDNA ASCII without DNS lookup; IP literals remain literals,
  with IPv6 brackets distinguishing an explicit port. Explicit ports retain
  their numeric value.
- The engine reports the resolved absolute log directory even with logging off
  ([intergalactive/galaxy#36](https://github.com/intergalactive/galaxy/issues/36)).
  The explicit file-logging bit enables the process sink unless the level is
  `none`. File-sink setup failures emit S01-027 and startup continues without
  file logging. A missing directory is never created by embedded startup;
  the file sink can initialize when the launcher supplies it. Only a
  constructed engine publishes the staged sinks and level. Retention waits
  for no-link directory initialization, which can occur on a later append.
  Logging is committed outside the registry lock;
  lookups hide reserved IDs until that commit completes. Embedded and
  standalone log setup reserve sink slots before doing filesystem work
  outside the logging lock. Failed construction releases sink reservations
  before returning and leaves the previous logger unchanged. Embedded engine
  cleanup drains the sinks that startup registered after host finalization,
  even on failure. Explicit host shutdown also flushes host events before
  draining the sinks. The executable's serving and shutdown integration
  remain separate.

## Spec gaps and conservative choices

- Resolving the log directory must not create it. The startup rules do not
  define enabled file logging if that directory is absent. Embedded startup
  keeps file logging enabled without creating directories. Writes cannot
  succeed until the directory exists; existing sink drop accounting applies.
  Relative `--log-dir` is resolved against the working directory at startup.
- The .NET Unix environment API replaces malformed UTF-8 with U+FFFD and
  does not expose the original bytes. Omit inherited Unix entries containing
  that character rather than retaining potentially malformed entries or
  traversing mutable native environment memory. This also omits a literal
  U+FFFD in an inherited entry; strictly decoded JSON overrides preserve it.
  Changes made through native Unix APIs that are not visible to .NET are not
  part of this snapshot.
- The snapshot does not build shell or MCP child environments. When those
  paths land, remove Windows secrets on an ASCII uppercase match or, when
  either name is non-ASCII, on a Unicode simple uppercase match.

## Alternatives considered

Use the executable parser unchanged: it would reject embedding-specific
arguments that the host must ignore. Move configuration to environment
variables: that would let an unrelated caller's settings change paths or
offline state. Create the log directory on the first write: that would
violate the embedded directory-ownership requirement.

## Amendment — 2026-12-20

[Issue #142](https://github.com/intergalactive/galaxy/issues/142) and
[issue #144](https://github.com/intergalactive/galaxy/issues/144) supersede the
interim log-directory and publication decisions above.

- Resolve and report an absolute log directory without creating it. Launch
  validation checks non-empty `--log-dir` after `--log-level` (items 11 and 10
  respectively). Relative paths fail with S01-075; an empty value uses
  `<data-dir>/logs`.
- Enabled process file logging creates only the final directory component
  (`0700` on Unix); its parent must exist. The process logger opens the final
  component without following links and opens the lock and log relative to
  that verified handle. If directory creation or file opening fails, or the
  path is not a directory, emit S01-027 to stderr and continue with
  `runtimeConfiguration.logging.fileLogging: false`. Disabled file logging
  creates nothing.
- A start stages its requested level, resolved directory and file-logging
  setting without configuring the logger. After successful engine construction,
  the first start to commit configures and publishes those settings in one
  serialized step. A failed engine construction publishes nothing. A file
  setup failure still commits, with file logging off. Later starts use and
  report the published settings, queue one warning naming any differences to
  that start's stderr, and do not reset a runtime ceiling change. Warnings use
  the same serialized writer as normal stderr records, but are best effort:
  they do not depend on a host keeping its stderr sink open and do not count
  toward the host's stderr drain. Each record
  reads the ceiling, file sink and file debug override from one immutable
  snapshot; runtime ceiling changes replace the snapshot atomically. The
  process writer remains shared across host shutdowns; shutdown flushes pending
  file records without stopping the writer.
- The process logger exposes a shared, once-per-process retention entry point.
  File logging uses it after opening the process log. A future extension host
  can use it after opening the first stderr sidecar with file logging off. An
  unarchived extension sidecar with no owner log uses its own PID and
  modification time for protection. This amendment adds no sidecar writer.

## Amendment — 2026-12-29 (#200)

[Issue #200](https://github.com/intergalactive/galaxy/issues/200) bounds the
shared stderr writer when its consumer stops reading.

- Host shutdown waits for its owned stderr sink for at most
  `Limits.ServerShutdownTimeout` (30 seconds), measured on the engine clock
  from the start of the logging stage. This is the bound already used for the
  host-event flush. A timeout fails the shutdown like the other
  finalization-stage timeouts, but the host still releases its stderr
  registration so a later start can own stderr. The closed sink accepts no
  more records; records already queued stay queued for the writer.
- Launch diagnostics write synchronously only when the shared writer is idle.
  If a record is queued or being written, the start queues the diagnostic once
  in the diagnostic lane and returns its result without waiting. A rejected
  diagnostic counts as a process log drop.
- Ordinary stderr records cannot use the last 64 Ki characters of the shared
  queued-character budget. Only diagnostics can use that reserve, so ordinary
  traffic cannot crowd out a warning or launch diagnostic.
