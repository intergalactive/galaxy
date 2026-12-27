# ADR-0171: Attachment content parts and reminders

- **Status:** Accepted
- **Date:** 2026-12-27

## Decision

- Keep admission metadata-only ([ADR-0158](0158-metadata-only-attachment-intake.md)).
  At user-message preparation, stage files with PNG, JPEG, WebP or GIF
  suffixes using the resolved workspace member's local execution target.
  Read only regular files, bound the stream read to the image byte cap, and
  retain the frozen tagged-file line when staging is unavailable. A
  successful read records a content-addressed binary asset before the user
  message, and the attachment references that asset instead of a frozen line.
  The suffix selects staging and MIME; it does not validate the image bytes.
- Projection remains filesystem-free. It uses the recorded assets and
  native-document negotiation, and takes attachment parts in their original
  order. Inline text shares a per-message 4 MiB UTF-8 budget after XML
  escaping and framing. An over-budget or undecodable element contributes
  only its label and leaves the remaining budget unchanged.
- Honor the [native-document MIME interim](https://github.com/intergalactive/galaxy/issues/597):
  a PDF suffix alone is not trusted metadata and never enables a document
  upload. Render existing file assets as documents only when their MIME is
  negotiated. The document reminder uses the recorded negotiated list, not
  the number of document parts.
- Treat only a declared `supports.vision: true` (provider or static catalog)
  as vision support. A missing declaration stays unknown in model metadata;
  for the current request it gets the same containment as an explicit
  negative: replace each user image part with S18-013 and do not add an
  image reminder. Reminders occupy their existing ordered template slots.
- Measure image asset staging time, managed allocations, and cold process
  time. PR comparisons are advisory. Nightly comparisons enforce the same
  +10% p50 and +15% p95 limits when a matching pinned baseline is available.

## Later

Image validation and resizing, blob intake, and sandbox-based filtering
are outside this decision.
