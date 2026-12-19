# Runtime logging and diagnostics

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
