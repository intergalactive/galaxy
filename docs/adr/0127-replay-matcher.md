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
depend on the leaf, and no new public API or recording field is needed.

Project recorded messages into the same canonical JSON shape as live model
requests. Redact both sides with the active filter, then normalize both with
the calling session's options. Fold adjacent user messages only in the match
view so the original recording is still available for reply rendering. A
marker-bearing user message immediately following a viewed-image result may be
omitted if that image message is absent from the live user run. Format 1 cannot
distinguish an attachment from a relocated image in every layout; see
[intergalactive/galaxy#499](https://github.com/intergalactive/galaxy/issues/499).

Prefer a canonical format match to an unformatted fallback, preserving file
order within each class. Atomically claim each terminal error or hold once per
run. Assistant replies remain reusable, with their original file index and
payload. Miss diagnostics come only from the redacted, normalized match view.

## Consequences

The matcher selects an outcome and preserves the live mappings; it does not
render responses, intercept transport, register scripted replies, check
stamps, or capture responses.
