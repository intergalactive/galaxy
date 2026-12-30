# ADR-0186: File effect driver

- **Status:** Accepted
- **Date:** 2026-12-28
- **Amended by:** [ADR-0214](0214-rewind-capture-seam.md) records a verified
  rewind postimage when a timed-out write settles.

## Context

File tools need a shared effect boundary for paths, permission and byte
preservation. The planning component cannot depend on runtime effects.

## Decision

- Keep the effect driver in `Galaxy.Runtime` and tool permissions and result
  shaping in `Galaxy.Runtime.Tools`, following
  [ADR-0005](0005-layering-exposure-and-seam-registry.md) and
  [ADR-0092](0092-tool-vocabulary-and-component-boundaries.md).
  Pass the tool-specific behavior into the driver through Core's
  `IFileEffectInvocation` contract. The driver controls when to ask for
  approval and report a committed edit, but does not own tool call, edit or
  result types. Tests compose the contract with the session invoker and
  result shaper. Model-facing tool registration will supply that adapter when
  it wires the driver.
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
  and hard links; use an exclusive open when creating a new entry. Caller
  cancellation and the injected deadline can stop a write before the
  write-open boundary. After crossing it, neither cancels the provider.
  If the 30-second deadline ends the driver's wait, report a timeout with
  unknown file state, without recording an edit or a speculative rewind
  postimage. A continuation retains the path lock until the provider settles
  and its rewind capture completes. Since
  [ADR-0214](0214-rewind-capture-seam.md), the continuation then records a
  postimage only if it verifies the bytes as this write's; otherwise it
  records `skipped`. It never adds a late edit, result or event. An I/O
  failure can leave partial contents; we accept that trade-off rather than
  require atomic replacement, which §11.1 does not require.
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
retain their own follow-up slices. An in-place write preserves hard links.
Hard-link identity locking is out of scope: §§8.1 and 11.1 key the mutex by
normalized path, with symlink resolution but no inode-identity lookup.
