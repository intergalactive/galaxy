# ADR-0171: Attachment content parts and reminders

- **Status:** Accepted
- **Date:** 2026-12-27

## Decision

- Keep admission metadata-only ([ADR-0158](0158-metadata-only-attachment-intake.md)).
  Live sessions keep image paths as frozen tagged-file lines: the resolved
  workspace member's attachment and read policy is not yet wired into
  preparation. OS readability alone is not authorization. Only an explicit
  authorized workspace file resolver can enable staging; it must authorize
  the path for the resolved member before returning the execution seam.
- For authorized PNG, JPEG, WebP and GIF paths, stage regular files up to
  3 MiB. Per message, try at most 16 distinct paths and spend at most two
  maximum-sized reads, including one lookahead byte per maximum-sized
  read. Reuse repeated paths and record each asset before staging the next.
  Unavailable and skipped images keep the frozen path; size and read-budget
  omissions are recorded as metadata. A recorded image replaces the frozen
  line with an asset reference, so replay never opens the file.
- Projection remains filesystem-free. It uses the recorded assets and
  native-document negotiation, and takes attachment parts in their original
  order. Inline text shares a per-message 4 MiB UTF-8 budget after XML
  escaping and framing. An over-budget or undecodable element contributes
  only its label and leaves the remaining budget unchanged.
- Apply the [native-document decision](https://github.com/intergalactive/galaxy/issues/597)
  during user-message preparation. Intersect wire and model MIME support;
  prefer the execution target's version-bound MIME, using a `.pdf` suffix
  only to nominate a candidate when target MIME is absent. Client MIME,
  display names and asset IDs do not establish type. Ranges remain path-only.
- For a candidate of at most 10 MiB, require the resolved workspace member's
  read, sandbox and exclusion grant for that file version. Read through the
  same target once. Match the opened handle's identity, regular-file kind
  and size, then recheck both handle and path after the bounded read. The
  owned PDF detector checks the header, end marker and cross-reference
  structure; it does not parse or render the document. Failure, conflicting
  evidence or a missing detector freezes path delivery; denial records a
  denied path line, and a later grant cannot override an intake denial.
  Only fully verified bytes become a resource asset. Each delivered
  occurrence counts its JSON-encoded base64 bytes toward the 64 MiB per-message
  budget, even for shared assets. Excess occurrences keep frozen path lines.
- The local Linux and macOS seam compares device, inode, change and
  modification times and size. Other targets must supply equivalent
  versioned metadata and handles. Where the policy or versioned seam is
  unavailable, delivery stays path-only. Default live workspaces are
  path-only in P03; P14.11 wires authorization into preparation.
  Retry and replay reuse the asset and recorded negotiation;
  a frozen range stays path-only even when another occurrence of the same
  path uploaded the whole document. The document reminder uses the recorded
  negotiated list, not the number of document parts.
- Treat only a declared `supports.vision: true` (provider or static catalog)
  as vision support. A missing declaration stays unknown in model metadata;
  for the current request it gets the same containment as an explicit
  negative: replace each user image part with S18-013 and do not add an
  image reminder. Declared vision gets the image reminder only if
  projection can render a prepared file image or an image blob.
  Reminders occupy their existing ordered template slots.
- Measure image asset staging time, managed allocations, and cold process
  time. PR comparisons are advisory. Nightly comparisons enforce the same
  +10% p50 and +15% p95 limits when a matching pinned baseline is available.

## Later

The suffix selects staging and MIME, not the format of the bytes. P08
stage 6 owns image validation and resizing. Blob intake and sandbox-based
attachment filtering are also outside this decision.
