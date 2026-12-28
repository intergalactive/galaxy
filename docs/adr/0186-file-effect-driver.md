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
  symlinks. Nonlocal providers supply their path flavor and staging sibling
  without translating to host syntax. Refuse Windows UNC and device paths
  both on input and after resolution; allow extended local drive paths.
  The workspace model can later route across members
  with this same interface: primary follows cwd; absolute paths need not be
  in the primary member. Neither member discovery nor path policy lands here.
- Route stat, original reads, attribute reads and writes through the selected
  execution target. Serialize mutation from original read through permission,
  write, edit fact and the rewind slot, keyed by provider domain and physical
  path. Exclusively stage and flush a same-directory file through the execution
  target, then publish it by rename. Cancellation before publication deletes
  only the stage. A publication that has started is not canceled; successful
  rename records the edit and rewind slot even if cancellation or the injected
  30-second deadline races it. If the deadline expires during an unresponsive
  rename, the caller gets a timeout, but the lock and settlement observer
  remain until the provider has finished. This is a single-file publication,
  not a multi-file transaction.
- Plan changes against lossy decoded UTF-16 offsets. Record each invalid
  UTF-8 span and splice normalized replacement bytes into the original rather
  than encoding the whole document. Retain the BOM. Diffs compare the actual
  decoded preimage and postimage without altering CR; permission previews omit
  sides that are not losslessly representable. Check byte equality separately:
  skip byte-identical proposals and refuse byte changes with an empty text
  diff. Limit preimage reads and encoded proposals before generating the
  permission diff.
- For a new file use simple `.gitattributes` Git wildmatch rules for `eol`, from the
  selected repository root through the containing directory, last match
  wins. Until routing supplies a repository root, the local resolver uses
  the nearest `.git` file or directory found through the target. This is
  a minimal reader, not Git's full attribute stack or quoted
  rule grammar. Treat a NUL as evidence of binary content and preserve that
  input verbatim; without an attribute, text is normalized on Windows and
  preserved elsewhere.

## Consequences

The driver is callable by later tool slices and does not register model-facing
tools. Sandbox, exclusions, protected paths, verifier and rewind storage
retain their own follow-up slices. Physical paths do not collapse hard links.
Provider cancellation is cooperative and does not undo an already-started
publication.
