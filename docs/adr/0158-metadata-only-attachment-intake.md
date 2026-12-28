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
Reserve a FIFO position for single and batch sends before preparing
attachments. Do not hold the queue writer during preparation. Live
steering bypasses the FIFO position; if the consumer ends before commit,
falling back to FIFO must honor the reservation.

For files above the cap, report size in 1,048,576-byte units using invariant
formatting. Other regular files get the path-only form, including when a
range was requested but no line count is available. Preserve the range in
the recorded attachment. See [galaxy#583](https://github.com/intergalactive/galaxy/issues/583)
for the unresolved metadata-only range form. Freeze the result in
`taggedFilesEntry`. Replay uses that line or the legacy path fallback and
does not consult an execution target.

Stat also supplies no MIME type. A file that lacks trusted MIME metadata
stays on the path route, even if the wire and model support native PDF.
A `.pdf` suffix identifies a possible document for fallback reporting, not
permission to upload bytes. See [galaxy#597](https://github.com/intergalactive/galaxy/issues/597).

The path and non-title GitHub reference fields render verbatim. Reject
structural delimiters in those fields on new sends until the contract
defines an encoding; see [galaxy#582](https://github.com/intergalactive/galaxy/issues/582).
This does not modify any recorded tagged-file line.

## Update — 2026-12-27

New messages with attachments record `attachmentXmlVersion: 2`. Tagged-file
and GitHub reference fields escape XML characters and their line and field
delimiters once; frozen lines and historical rendering stay unchanged. Single,
batch, and immediate sends discard any schema-valid client `taggedFilesEntry`
before preparation. Only the runtime freezes the line.

At publication, render a redacted path from its source text before XML
escaping, then redact the complete rebuilt line with the same publication
snapshot. Keep the intake or staging suffix, and use the original path
for filesystem access.

A selected target may supply a trusted line count with its stat snapshot.
Use it for `line N of T lines` or `lines A-B of T lines`; with no trusted
count, keep the structured range and use the path alone unless an error or
size label applies. Intake never opens a file to count lines.
