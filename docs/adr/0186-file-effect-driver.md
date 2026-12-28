# ADR-0186: File effect driver

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

File tools need a shared effect boundary for paths, permission and byte
preservation. The planning component cannot depend on runtime effects.

## Decision

- The runtime driver takes a path resolver, not a repository root. Join
  relative paths to the current cwd without folding parent navigation. The
  execution target resolves the physical destination (or the parent of a
  missing leaf); that determines the lock key, including aliases through
  symlinks. The target selected by the input resolves the path; the final
  path then selects the effect provider, repository root and lock domain.
  Nonlocal providers supply their own path flavor. Refuse Windows UNC and
  device paths both on input and after resolution; allow extended local drives.
  The workspace model can later route across members
  with this same interface: primary follows cwd; absolute paths need not be
  in the primary member. P03.133 integrates session member routing. Member
  discovery, instructions and path policy remain outside this driver.
- Route stat, original reads, attribute reads and writes through the selected
  execution target. Serialize mutation from original read through permission,
  write, edit fact and the rewind slot, keyed by provider domain and physical
  path. Overwrite in place to preserve the destination's mode, ACL, owner
  and hard links; use an exclusive open when creating a new entry. The caller's
  cancellation and injected 30-second deadline apply up to the write-open
  boundary. After crossing it, wait under the lock for the open, write, flush
  and close to settle. Record success or return the I/O error, never a timeout
  for a write that may still complete. An I/O failure can leave partial
  contents; the write is not transactional.
- Plan changes against lossy decoded UTF-16 offsets. Record each invalid
  UTF-8 span and splice normalized replacement bytes into the original rather
  than encoding the whole document. Retain the BOM. Diffs compare the actual
  decoded preimage and postimage without altering CR; permission previews omit
  sides that are not losslessly representable. Check byte equality separately:
  skip byte-identical proposals and refuse byte changes with no visible text
  change in an edited span, even if another span produces a hunk. Limit
  preimage reads and encoded proposals before generating the
  permission diff.
- For a new file use simple `.gitattributes` Git wildmatch rules for `eol`, from the
  selected repository root through the containing directory, last match
  wins. Attribute reads use a provider no-follow open under the same local
  path restriction; linked attributes and providers without a no-follow
  open are skipped. Until routing supplies a repository root, the resolver uses
  the nearest `.git` file or directory found through the target. This is
  a minimal reader, not Git's full attribute stack or quoted
  rule grammar. Treat a NUL as evidence of binary content and preserve that
  input verbatim; without an attribute, text is normalized on Windows and
  preserved elsewhere.

## Consequences

The driver is callable by later tool slices and does not register model-facing
tools. Sandbox, exclusions, protected paths, verifier and rewind storage
retain their own follow-up slices. An in-place write preserves hard links,
but the path-keyed mutex does not serialize distinct hard-link names.
