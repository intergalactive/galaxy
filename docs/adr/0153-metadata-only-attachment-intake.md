# ADR-0153: Metadata-only attachment intake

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

For files above the cap, report size in 1,048,576-byte units using invariant
formatting. Below the cap, report a requested range as `line N` or
`lines A-B`, without an `of … lines` suffix when no line count is available.
Other regular files get a path-only line. Freeze the result in
`taggedFilesEntry`. Replay uses that line or the legacy path fallback and
does not consult an execution target.
