# ADR-0186: File effect driver

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

File tools need a shared effect boundary for paths, permission and byte
preservation. The planning component cannot depend on runtime effects.

## Decision

- The runtime driver takes a path resolver, not a repository root. Resolve
  relative paths against the session's current working directory; select the
  provider, identity domain and optional repository root for the **resolved
  path**. Nonlocal providers can supply their path flavor without translating
  paths to host syntax. Refuse local Windows network and device paths before
  binding the target. The workspace model can later route across members
  with this same interface: primary follows cwd; absolute paths need not be
  in the primary member. Neither member discovery nor path policy lands here.
- Route stat, original reads, attribute reads and writes through the selected
  execution target. Serialize mutation from original read through permission,
  write, edit fact and the rewind slot, keyed by provider domain and normalized
  path. On a 30-second injected-clock filesystem timeout, request cancellation
  and return without waiting for the provider; hold the key until the
  interrupted operation settles so an uncooperative write cannot overlap the
  next write. This is not an atomic filesystem transaction.
- Plan changes against lossy decoded UTF-16 offsets. Record each invalid
  UTF-8 span and splice normalized replacement bytes into the original rather
  than encoding the whole document. Retain the BOM. Diffs compare the actual
  decoded preimage and postimage without altering CR; permission previews omit
  sides that are not losslessly representable. Do not write if the bounded
  diff cannot be generated for permission.
- For a new file use simple `.gitattributes` glob rules for `eol`, from the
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
retain their own follow-up slices. Normalized paths do not collapse aliases
such as hard links. Provider cancellation is cooperative and does not undo an
already-started write.
