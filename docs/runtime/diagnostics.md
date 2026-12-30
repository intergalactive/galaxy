# Runtime logging and diagnostics

## Standalone stdio

Launch `galaxy-runtime --stdio --data-dir /absolute/private/path` and send a
framed `connect` request on stdin. Stdout carries only protocol frames, with
no readiness line. Content-Length is the default; use `--framing ndjson`
to select newline-delimited JSON. Use `-C <dir>` to set the working directory.

Close stdin or send `runtime.shutdown` to stop the server. After flushing
the shutdown reply, it exits within five seconds even if stdin remains open.
A clean exit returns `0`; launch, transport or shutdown failures return `1`
and report diagnostics on stderr. `--print-schema <name>` instead writes the
embedded schema bytes and exits without starting a server. Names are `api`,
`session-events`, `lifecycle-diagnostics` and `bundle`.

## Standalone TCP

A peer reset while the runtime is reading is treated like EOF. It closes only
that connection and does not produce a diagnostic for the disconnect. Other
peer I/O or drain failures can still be reported on stderr.

## Logging

Runtime log records are redacted before delivery. Registered secrets and URL
credentials are replaced with `******`. Standalone clients do not receive raw
log records on the protocol connection; stdout is reserved for protocol output.

`--log-level` sets the ceiling. The default is `info`; accepted levels are
`none`, `error`, `warn`, `info`, `debug`, and `trace`. `off` and `silent` mean
`none`, `warning` means `warn`, `verbose` means `debug`, and `all` means `trace`.

Set `GALAXY_RUNTIME_PROCESS_FILE_LOGGING=1` to enable file logging; other
values such as `true` do not enable it. Level `none` disables it. `DEBUG=1`
or `GALAXY_AGENT_DEBUG=1` (also `true`) overrides the file ceiling to `debug`
without changing stderr or host delivery.

Logs are placed in `--log-dir`, or in `logs` under `--data-dir` when the option
is missing or empty. The active `process-<epochMs>-<pid>.log` has up to four
numbered 10 MiB archives, newest first. Startup prunes unprotected logs older
than seven days or outside the newest 50. Recent active files belonging to
live or unknown PIDs are protected; numbered archives are not.

## Launch validation

The launcher must supply an existing, absolute `--data-dir` that it owns.
On Unix, the directory must grant no permissions to group or others.
The runtime never creates it and does not use a home directory to locate it.
Each `--config-source` is an existing absolute directory; sources retain
their launch order. `--secret-store memory` is the default. It neither probes
the OS keychain nor writes secret files, and saved secrets do not survive a
runtime restart. Selecting `file`, `encrypted-file`, or `os-keychain` fails
startup in this build; no store falls back to `memory`. The `environment` and
`ambient` proxy modes are supported.

The wrapper checks the syntax of `--secret-store-key` and
`--secret-store-new-key` before reporting that `encrypted-file` is unavailable.
It does not open a file or read a descriptor for an unavailable backend.

Use `--model-family SLOT` to set the fallback model-policy slot for the
launch. It overrides `service.agent.modelFamily` from configuration files,
but an eligible behavior model ID still takes precedence.

Use `--session-idle-timeout SECONDS` to close idle sessions. The value is whole
seconds; `0`, or no flag, disables the timeout. The runtime checks sessions
every timeout period, at most every 5 minutes. It closes a session with
*TimedOut* when no request or dispatched callback has touched it for the
timeout, it has no running work, and it is neither retained nor ownerless.
Attached clients do not keep a session open. A value that is not whole seconds
is ignored with a warning in the runtime log; the last valid value wins. A
missing value fails with S01-003. See
[ADR-0213](../adr/0213-connection-loss-reaping-and-idle-timeout.md).

Use `--offline-allow-host HOST[:PORT]` only with `--offline`; IPv6 addresses
with a port need brackets. `connect` reports the normalized offline
configuration and the resolved absolute `runtimeConfiguration.logging.directory`,
whether file logging is enabled or not. Reporting the path does not create it.
Embedded startup never creates the log directory; supply it before launch if
process logs must be written immediately. Embedded launch diagnostics go to
stderr; when validation or engine construction fails, startup returns zero.
