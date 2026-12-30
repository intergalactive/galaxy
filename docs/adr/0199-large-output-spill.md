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
scalar boundary: it drops a trailing high surrogate rather than split a pair. JSON up to 5 MiB is pretty-printed in the file
when it can be re-encoded; otherwise the original bytes are written. Its size is the size of the original text.

The threshold is the first valid positive byte count from the
`GALAXY_LARGE_OUTPUT_THRESHOLD_BYTES` knob, the session's `largeOutput.maxSizeBytes`,
the explicitly configured `tools.largeOutput.maxSizeBytes` setting (not its schema default), and, under the `lean`
profile, `clamp(floor(0.32 × promptLimit), 2,048, 20,480)`. Otherwise it is
20,480 bytes. `enabled: false` turns spilling off. `outputDir` defaults to the
OS temp directory for local sessions.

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
  full, without a marker, even above the display limit. A host's independent
  byte cap can still shorten that log without adding a marker.
- Under a host byte cap, the head is shortened first. If the suffix alone does
  not fit, the short marker is used, cut to the cap: S08-178 variant 1
  `[Truncated]`, or `[Truncated; full output spilled]` after a spill.
- A result with `skipLargeOutputProcessing` is left unchanged, and so is a
  child call of a program.

## Files, cleanup and attribution

Spill files are created with owner-only access in one step: mode `0600` on
Linux and macOS through the create mode, and on Windows a protected ACL whose
only entry gives the current user full control. The filesystem resolves the
destination directory before opening the file, following
symlinks before evaluating `..`. The path used at creation is also the path
used for display, attribution, and cleanup. The root session's registry
attributes a file to its call only after the write, flush and close succeed.
If any of those steps fails or is cancelled, the partial file is
deleted or queued for deletion even when completed spill files are kept. Session
cleanup, through the large-output hook, deletes the files unless
`GALAXY_KEEP_TEMP_FILES=true`. A missing file counts as deleted. A file that
cannot be deleted is logged and moved to a process-owned cleanup queue, not
left in the session's attribution registry.

The tool layer sees this work only through `IToolOutputProcessor`, which the
host implements, so the tool assembly stays free of file, clock and telemetry
access. A tool reports a file it actually reads through its dispatch's read observer.
When the path is a spill file, the call's `execute_tool` span gets
`galaxy.tool.spill_source_call_id` with the id of the call that wrote it. The
span is owned by a call occurrence, so overlapping calls with the same provider
ID still attribute their reads and output facts to separate spans. Each span
also carries the 08 §7.7.1 `large_output_*` and `large_session_log_*`
attributes. These attributes go only on the span that `StartCall` opened for
that call. When no span was opened, nothing is tagged, so an ambient span
never receives them.

## Decisions

The owner settled the open points in
[#757](https://github.com/intergalactive/galaxy/issues/757) and
[#684](https://github.com/intergalactive/galaxy/issues/684):

- **Threshold.** The process knob wins, then the session option, then the
  merged setting, then the `lean` formula, then 20,480. An invalid candidate
  (not a positive integer) is skipped during resolution; wire validation is
  unchanged. An `outputDir` that is not fully qualified is ignored.
- **`pathSeparator`.** It is a session option only; the settings layer ignores
  it. It changes only the path shown to the model. The log, filesystem,
  attribution, cleanup and any future grant use the native path.
- **Warm resume.** An omitted `largeOutput` keeps the current overrides. A
  supplied object replaces the override layer, so `{}` restores the inherited
  defaults. Create and resume decode the override before publishing a reply
  or changing the session; malformed strings reject the request.
- **Spans.** The turn tool phase opens `execute_tool` spans on the runtime
  activity source, named by `GALAXY_OTEL_SOURCE_NAME` (default `galaxy`). A
  standalone shaper opens no span. The 08 §7.7.1 attributes are recorded only
  for an attempted spill, with `written_to_file: false` when the write fails.
  `estimated_tokens` counts at most the first 4,096 UTF-16 units of the
  original model text, cut on a scalar boundary, and scales the count by the
  full length over the sample length. The sample is never exported.
- **Cleanup.** It runs after every final teardown of the root session, with or
  without a close reason. A client detaching while the root stays alive does
  not trigger it. Failed deletions are retried after route removal and again
  on later session or engine teardown. A missing file counts as deleted.
  Grant revocation joins cleanup when read grants land.
- **No separate session log.** The log reuses the model text's spill outcome
  and file, registered and cleaned up once. A failed write is logged once and
  not retried. A separate log never points at the model text's file.
- **Explicit session log.** Its spill is attempted independently, even when
  the model-text write failed. A failed write keeps the original text. Failed
  tool completions carry their shaped log without changing the error envelope.
- **MCP blocks.** MCP inline `contents` stay verbatim. Only the ordinary text
  takes part in spilling.
- **Read attribution.** `RecordRead` is the shared hook. `view`, `grep`/`rg`,
  shell and later readers call it as they land, and only for an actual read of
  a registered spill file, never for a mention of its path. Tests use a fixture
  reader.
- **Host byte caps.** No host passes a byte cap yet, so the cap logic is used
  only by hosts that call it.

Later slices move the spill directory to the session filesystem, add the read
grant, attribute subagent reads of a parent's spill, and add the shell spill
queue.
