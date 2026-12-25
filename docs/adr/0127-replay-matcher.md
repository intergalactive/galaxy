# ADR-0127: Run-scoped replay matching

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

The immutable recording snapshot and the replay normalizer come from
[ADR-0117](0117-recording-reader-and-launch-options.md) and
[ADR-0010](0010-replay-request-normalizers.md). Matching also needs the
process secret filter and mutable, per-run state for terminal responses.

## Decision

Keep the matcher in `Galaxy.Runtime.Replay`. The leaf now references
`Galaxy.Base` for the typed recording and redaction filter. Core does not
depend on the leaf, and no new public API is needed.

Project recorded messages into the same canonical JSON shape as live model
requests. Redact both sides with the active filter. Use the already-normalized
input path for format-1 recordings so an inner success envelope stored as
tool content is not unwrapped again. Apply per-test callbacks only to the
live request; recordings already include their output. Apply the same
session path settings to both sides.

Every tool call retains the required format-1 `arguments` string. Omitted
`type` defaults to `function`, which uses JSON `arguments`. A custom call
uses the optional `type: custom` and `input` fields and supplies `'{}'` as
its compatibility `arguments` value. Older format-1 readers can still load
the record, ignoring the extension. The matcher uses raw `input` for custom
calls without JSON compaction.

Fold adjacent user messages only in the match view so the original recording
is still available for reply rendering. Omit an absent standalone image
message only when the recording explicitly marks the user message
`relocatedToolImage: true`, regardless of paragraph breaks in its description.
Align each user run so optional images cannot consume a required attachment.
Unmarked legacy messages stay in the match even
after a successful `view`: adjacency and `[image]` do not establish origin. See
[intergalactive/galaxy#499](https://github.com/intergalactive/galaxy/issues/499).

Compare response formats using format-1 numbers: fractions use the shortest
round-trip double representation, whole numbers retain their exact value,
and quoted numbers remain strings. Prefer a canonical format match to an
unformatted fallback, preserving file order within each class. Atomically
claim each terminal error or hold once per run. Assistant replies remain
reusable, with their original file index and payload. Miss diagnostics come
only from the redacted, normalized match view.

## Consequences

The matcher selects an outcome and preserves the live mappings; it does not
render responses, intercept transport, register scripted replies, check
stamps, or capture responses.
