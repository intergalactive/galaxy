# ADR-0158: Metadata-only attachment intake

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

The attachment XML contract lets a tagged file describe its length or a
requested line range. A filesystem stat does not report a file's line count,
and attachment intake must not open a file to find one. A workspace can route
different paths to different execution targets.

## Decision

Before publishing queued work, resolve each absolute attachment path through
the session's workspace and use the selected target's stat. List direct
children only when a directory attachment resolves to a directory. A
non-regular entry contributes an error with its kind, not a stream.
Reserve the send's FIFO position before starting preparation, and do not
hold the queue writer while the attachment is being inspected.

For files above the cap, report size in 1,048,576-byte units using invariant
formatting. Other regular files get the path-only form, including when a
range was requested but no line count is available. Preserve the range in
the recorded attachment. See [galaxy#583](https://github.com/intergalactive/galaxy/issues/583)
for the unresolved metadata-only range form. Freeze the result in
`taggedFilesEntry`. Replay uses that line or the legacy path fallback and
does not consult an execution target.

The path and non-title GitHub reference fields render verbatim. Reject
structural delimiters in those fields on new sends until the contract
defines an encoding; see [galaxy#582](https://github.com/intergalactive/galaxy/issues/582).
This does not modify any recorded tagged-file line.
