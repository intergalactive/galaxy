# ADR-0225: Permission-gated view tool

- **Status:** Accepted
- **Date:** 2026-12-31
- Slice: P03.121

## Context

The model needs one read-only tool for local text, images, PDFs and directory
listings. The tool must not reveal that a path exists before its read request
is approved. A path can belong to a different workspace member without
changing the session's working directory.

## Decision

- Resolve the input spelling without consulting the filesystem, then request
  read permission. Only after approval does the tool bind to the path's
  execution target and resolve its physical path. When that path changes,
  authorize it separately before reading or listing it. Refuse nonregular
  entries without opening them and use the no-follow read seam when exposed
  by the target.
- List direct, non-hidden entries in ordinal order. Stream text in 64 KiB
  chunks, split on LF, and bound the rendered result independently of the
  input size. A viewed directory or text range produces a pseudo-diff for
  the session log; the model sees the raw text and any continuation.
- Detect PDFs by extension and header, and use PdfPig on bytes obtained from
  the execution seam, never by passing it a path. Attach eligible whole
  documents only when the active provider route accepts PDF tool results.
  Keep the attachment in canonical history so subsequent requests can
  project it for their route. For text extraction, render complete pages
  within the limits unless the first selected page alone exceeds the byte
  budget. In that case, show its prefix and continue at the next page.
  Image bytes pass through the existing tool-result image processor.
- The read prompt uses the session's pending-request store and an opted-in
  attachment; without a responder or an existing allow-all decision, it
  fails closed. This slice does not implement remembered approvals or the
  sandbox and password-redaction policies.

## Interim choice

A trailing directory separator supplies the directory-listing intention.
Otherwise the initial intention uses the file-read wording rather than
probing the path before authorization. See
[intergalactive/galaxy#839](https://github.com/intergalactive/galaxy/issues/839).
