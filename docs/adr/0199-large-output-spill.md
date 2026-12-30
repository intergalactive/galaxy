# ADR-0199: Spill large tool output to private files

- **Status:** Accepted
- **Date:** 2026-12-30
- Slice: P03.102

Result shaping now has its step 4 (08 §7.7). After a tool call returns, the
session's large-output processor looks at the model text and the session log
separately. Each one that is strictly greater than the threshold in UTF-8
bytes is written to `<outputDir>/<epoch-ms>-galaxy-tool-output-<uuid-hex>.txt`.
The model then sees the S18-027 message from the shared builder: `Output`, or
`Program output` for `run_program`, the shared size format, the grep tool name
(`rg` when the session offers it, otherwise `grep`) and a 500-unit preview
(200 under the `lean` profile). The preview is a plain head that ends on a
scalar boundary: it drops a trailing high surrogate rather than split a pair. JSON up to 5 MiB is pretty-printed in the file.
Its size is the size of the original text.

The threshold is 20,480 bytes by default. The session's `largeOutput` option
wins, then `tools.largeOutput` from the settings sources, then the
`GALAXY_LARGE_OUTPUT_THRESHOLD_BYTES` knob. Under the `lean` profile, when
none of these sets a threshold, it is
`clamp(floor(0.32 × promptLimit), 2,048, 20,480)`. `enabled: false` turns
spilling off. `outputDir` defaults to the OS temp directory for local sessions.

## Session-log display

The session log follows the owner decision in
[#684](https://github.com/intergalactive/galaxy/issues/684):

- The spill test is the strict `>` threshold test above. The 5,000-unit display
  limit never causes a write.
- A log that is not spilled and is longer than 5,000 UTF-16 units becomes a
  scalar-safe 5,000-unit head, a blank line, and S08-178
  `[Truncated — full output (<size>)]`. No file, grant or cleanup entry is
  created.
- Only a successful log spill names a path:
  `[Truncated — full output (<size>) temporarily saved to <path>]`.
- A failed write is logged as a warning and keeps the original text or log in
  full, without a marker, even above the display limit.
- Under a host byte cap, the head is shortened first. If the suffix alone does
  not fit, the short marker is used, cut to the cap: S08-178 variant 1
  `[Truncated]`, or `[Truncated; full output spilled]` after a spill.
- A result with `skipLargeOutputProcessing` is left unchanged, and so is a
  child call of a program.

## Files, cleanup and attribution

Spill files are created with owner-only access in one step: mode `0600` on
Linux and macOS through the create mode, and on Windows a protected ACL whose
only entry gives the current user full control. The registry on the root
session records each file under the id of the call that wrote it. Session
cleanup, through the large-output hook, deletes the files unless
`GALAXY_KEEP_TEMP_FILES=true`. A missing file counts as deleted. A file that
cannot be deleted stays registered and is logged.

The tool layer sees this work only through `IToolOutputProcessor`, which the
host implements, so the tool assembly stays free of file, clock and telemetry
access. A tool that reads a file calls its `RecordRead` with its own call id.
When the path is a spill file, the call's `execute_tool` span gets
`galaxy.tool.spill_source_call_id` with the id of the call that wrote it. The
span also carries the 08 §7.7.1 `large_output_*` and `large_session_log_*`
attributes. These attributes go only on the span that `StartCall` opened for
that call. When no span was opened, nothing is tagged, so an ambient span
never receives them.

## Interim choices

These points are not settled by the spec. Each is the conservative interim
choice and may change:

- Threshold precedence is session option, then settings, then the knob, then
  the `lean` formula, then 20,480. The knob counts as an explicit threshold.
- An invalid value is ignored: a threshold that is not a positive integer, an
  `outputDir` that is not fully qualified, or a `pathSeparator` other than `/`
  or `\`.
- `pathSeparator` only changes the rendered path. The registry matches both
  the native and the rendered path.
- `session.resume` replaces the session's `largeOutput` only when the option is
  present.
- The `execute_tool` span is a minimal span from the `galaxy` activity source.
  The full span and the exporter come later.
- No host passes a byte cap to the runtime yet, so the cap logic is used only
  by hosts that call it.
- Cleanup runs on a session close that has a reason (server shutdown, last
  owner detached, destroy).
- When there is no separate session log, the log display reuses the model
  text's spill file. When that write fails, the log is kept unchanged and the
  write is not retried, so the failure is logged once.
- The 08 §7.7.1 attributes are recorded only when a spill is attempted.
  `estimated_tokens` comes from the session's o200k token counter on a
  4,096-unit sample.
- MCP inline blocks are not built, so `contents` is left unchanged.
- No built-in reading tool exists yet. `RecordRead` is the lookup that `view`,
  `grep`, shell and later readers must call; tests use a fixture reader.

Later slices move the spill directory to the session filesystem, add the read
grant, attribute subagent reads of a parent's spill, and add the shell spill
queue.
