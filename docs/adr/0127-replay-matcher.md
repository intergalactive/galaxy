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
requests. Redact both sides with the active filter. Format-1 tool content is
the final text, so do not rerun content rules or per-test callbacks on it.
Use the same session settings for the fields that still need normalization.
At comparison, join normalized text-only tool parts with newlines to match
the format-1 string. Do not discard non-text parts to force a match.

The optional tool-message boolean `toolInterrupted` records the interruption
classification before any callback can change the text. An explicit `false`
means ordinary output even when the text equals the interruption sentence.
When the field is absent, use exact equality with the canonical interruption
text for legacy recordings.

Every tool call retains the required format-1 `arguments` string. Omitted
`type` defaults to `function`, which uses JSON `arguments`. A custom call
uses the optional `type: custom` and `input` fields and supplies `'{}'` as
its compatibility `arguments` value. Older format-1 readers can still load
the record, ignoring the extension. The matcher uses raw `input` for custom
calls without JSON compaction.

The relocated-image policy in this paragraph is superseded by
[ADR-0156](0156-relocated-image-origins.md).
Fold adjacent user messages only in the match view so the original recording
is still available for reply rendering. Omit an absent standalone image
message only when the recording explicitly marks the user message
`relocatedToolImage: true`, regardless of paragraph breaks in its description.
Align each user run so optional images cannot consume a required attachment.
Unmarked legacy messages stay in the match even
after a successful `view`: adjacency and `[image]` do not establish origin. See
[intergalactive/galaxy#499](https://github.com/intergalactive/galaxy/issues/499).

Compare response formats using format-1 numbers: fractions use the shortest
round-trip double representation, mathematically integral values remain
exact even when written with a decimal point or exponent, and quoted numbers
remain strings. Prefer a canonical format match to an
unformatted fallback, preserving file order within each class. Atomically
claim each terminal error or hold once per run. Assistant replies remain
reusable, with their original file index and payload. Miss diagnostics come
only from the redacted, normalized match view.

## Consequences

The matcher selects an outcome and preserves the live mappings; it does not
render responses, intercept transport, register scripted replies, check
stamps, or capture responses.
