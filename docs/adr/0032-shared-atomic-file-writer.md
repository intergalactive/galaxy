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
An existing Unix target with an extended access ACL is rejected before
staging. On Linux, its group mode bits are the ACL mask; copying the mask
into an ACL-less file can grant the owning group access it did not have.
This is the interim policy pending a decision on extended ACL handling.
The writer removes a Linux staging file's inherited ACL before raising
permissions; creation at `0600` initially masks all non-owner entries.
On macOS, the writer rejects a parent with inheritable entries before
staging, and rejects an ACL found on the new file without writing bytes.
Removing a macOS ACL after creation would not revoke access from a handle
opened under that ACL. The writer verifies staged owner, group, mode, and
absence of an extended ACL before writing and again after flushing.

When the destination is a symbolic link, the writer preserves the link and
replaces its existing referent. Unix resolves paths in filesystem order
with `realpath` before using managed file APIs, so a `..` following a
directory link is interpreted relative to its referent.
A missing referent fails with `FileNotFoundException` before creating a
temporary file, leaving the link unchanged and the target absent
([#38](https://github.com/intergalactive/galaxy/issues/38)). The exception
names the caller's link path and the literal stored target, without folding
`..`.

Windows creates the staging file with the default ACL and a handle that
denies sharing for data reads and writes. For an existing target it applies
and verifies the discretionary ACL, including protection and inheritance
flags, before writing any bytes.
New files keep the default ACL. Owner and system audit ACL preservation are
out of scope. On filesystems that lack the relevant metadata (for example
FAT/exFAT), the writer does not apply it. If the metadata is present but
cannot be read, applied, or verified, the writer aborts before replacing
the target.
The staging handle retains delete access for cleanup if replacement fails,
regardless of the final ACL.

On Unix the writer pins the resolved directory and uses directory-relative
creation, cleanup, and commit. Windows pins the resolved directory and its
canonical local-volume ancestors against rename, and moves using that
canonical volume path. An initially absent file is committed only with
no-replace semantics (`renameat2`/`RENAME_NOREPLACE` on Linux,
`renameatx_np`/`RENAME_EXCL` on macOS, and `MoveFileExW` without
`MOVEFILE_REPLACE_EXISTING` on Windows). If a required primitive, stable
directory, file identity, or metadata cannot be obtained, the writer does
not fall back to an unconditional path-based move.

The writer resolves the caller's path again immediately before commit and
checks the pinned directory, the staging entry, and the original file's
identity and checked metadata. Windows repeats the checks on every rename
attempt. Mismatch aborts without publishing the staged file. Neither
`renameat` nor `MoveFileExW` provides compare-and-replace by file identity.
Callers must serialize competing namespace or metadata mutations for an
existing destination; revalidation detects changes observed before the
rename but cannot make the final check and rename indivisible against
an uncooperative writer.

The durable variant flushes the file before publication and syncs the pinned
parent directory after rename on Unix. Windows uses `MOVEFILE_WRITE_THROUGH`.
A directory-sync failure reports an unconfirmed durable commit: the new
file is already published, and the writer does not attempt to roll it back.

On Windows, only access denied, sharing violation, and lock violation during
replacement are retried, after 50, 100, and 150 ms. Writes and flushes are
never retried. The synchronous retry delay has one signature-scoped
async-discipline allowlist entry and holds no managed lock. A failure cleans
up the temporary file; if deletion also fails, both errors are reported.
The Unix implementation uses the pinned .NET runtime's portable open flags
and native stat layout; verify those shims when upgrading .NET.

## Alternatives considered

Writing in place exposes partial bytes to readers. Staging in a common
temporary directory can cross filesystems and lose atomic replacement.

## Consequences

Callers supply the destination and bytes and own parent directory creation,
locking, and any read-modify-write transaction. This writer does not change
settings, GlobalState, or launch behavior.
