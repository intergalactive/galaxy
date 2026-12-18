# ADR-0032: Shared atomic file writer

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

P02.22 and configuration spec §3.8 require one byte-oriented atomic writer
independent of settings and launch configuration. Readers must see the
previous file or the complete replacement, not a partially written file.

## Decision

`Galaxy.Base` writes to an exclusively created sibling of the final target.
Its short, independent name keeps the same-directory guarantee without
appending to a destination basename that may already be at the filesystem
limit. On Unix staging starts at `0600`; new files keep that mode.
Replacements preserve the existing target's permission bits (`0777`) and
owning group before writing any bytes ([#41](https://github.com/intergalactive/galaxy/issues/41)).
The writer never changes the owner and rejects a target owned by a different
user. Set-ID and sticky bits, ACLs, and extended attributes are not copied.
The writer clears inherited access ACLs on the staging file and verifies
the owner, group, and mode on the handle before writing and after flushing.
A mismatch aborts even if the kernel reported success. Preserving Unix mode
bits does not preserve effective access rules encoded only in an ACL.
The durable variant also flushes the file to disk before replacement; it
does not sync the parent directory.

When the destination is a symbolic link, the writer preserves the link and
replaces its existing referent. Unix resolves paths in filesystem order
with `realpath` before using managed file APIs, so a `..` following a
directory link is interpreted relative to its referent.
A missing referent fails with `FileNotFoundException` before creating a
temporary file, leaving the link unchanged and the target absent
([#38](https://github.com/intergalactive/galaxy/issues/38)). The exception
names the caller's link path and the missing target path.

Windows creates the staging file with the default ACL and an exclusive
handle. For an existing target it applies and verifies the discretionary
ACL, including protection and inheritance flags, before writing any bytes.
New files keep the default ACL. Owner and system audit ACL preservation are
out of scope. On filesystems that lack the relevant metadata (for example
FAT/exFAT), the writer does not apply it. If the metadata is present but
cannot be read, applied, or verified, the writer aborts before replacing
the target.
The same handle retains delete access for overwrite rename and for cleanup
if replacement fails, regardless of the final ACL. Do not use `File.Replace`:
it can remove the destination before reporting a replacement failure.
The rename buffer carries the original Windows path code units unchanged.

On Windows, only access denied, sharing violation, and lock violation during
replacement are retried, after 50, 100, and 150 ms. Writes and flushes are
never retried. The synchronous retry delay has one signature-scoped
async-discipline allowlist entry and holds no managed lock. A failure cleans
up the temporary file; if deletion also fails, both errors are reported.
The Unix group lookup uses the pinned
.NET runtime's portable native stat layout rather than OS-specific
`struct stat` layouts; verify it when upgrading .NET.

## Alternatives considered

Writing in place exposes partial bytes to readers. Staging in a common
temporary directory can cross filesystems and lose atomic replacement.

## Consequences

Callers supply the destination and bytes and own parent directory creation,
locking, and any read-modify-write transaction. This writer does not change
settings, GlobalState, or launch behavior.
