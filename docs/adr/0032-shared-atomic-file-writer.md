# ADR-0032: Shared atomic file writer

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

P02.22 and configuration spec §3.8 require one byte-oriented atomic writer
independent of settings and launch configuration. Readers must see the
previous file or the complete replacement, not a partially written file.

## Threat model

The writer guarantees crash-atomic publication of the destination and
correctness against cooperating writers and other users who do not already
have permission to mutate the destination namespace. Cooperating writers
serialize updates to an existing destination, including metadata and link
changes; atomic no-replace separately arbitrates creation of a new name.
A hostile same-user process that mutates the staging directory is out of
scope: it could write the destination directly. Administrators or other
principals explicitly granted equivalent namespace control are also
trusted. Crash atomicity describes the destination, not removal of an
abandoned staging entry or persistence without a durable commit.
Cross-user grants on open handles are in scope: changing a staged file's
ACL does not revoke rights that another principal already obtained, including
Windows `WRITE_DAC` and `WRITE_OWNER` opens that share modes do not prevent.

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
The interim Unix ACL policy is superseded by the revision below.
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
Windows resolves the referent by handle and uses extended paths for
absolute native opens and renames. This avoids dependence on the host's
long-path opt-in and retains UNC paths through commit-time revalidation.
A missing referent fails with `FileNotFoundException` before creating a
temporary file, leaving the link unchanged and the target absent
([#38](https://github.com/intergalactive/galaxy/issues/38)). The exception
names the caller's link path and the literal stored target of the failing
hop, without folding `..`.

Windows creates a replacement stage with an explicit, protected DACL
granting access only to the current user, who owns the stage. Both native
open paths supply the descriptor at creation. The writer verifies that the
volume honored it before applying and verifying the destination DACL.
If the private descriptor or destination ACL cannot be honored, the
replacement fails before any payload is written. Verification preserves
meaningful ACE order but does not depend on the serialized ACL header,
padding, or ordering within a run of ordinary allows or denies.
New files keep default inheritance; the revision below extends protected
staging to those writes too. Windows queries persistent ACL support with
`FileFsAttributeInformation` on local and SMB volumes, and fails closed if
it cannot establish support.
The writer does not copy the destination owner or system audit ACL. The staging handle
denies sharing for data reads, writes and deletion through publication and
retains delete access for cleanup regardless of the final ACL.

On Unix the writer pins the resolved directory and uses directory-relative
creation, cleanup, and commit. On filesystems with Unix permissions, the
resolved directory must be owned by the effective user or root. A directory
that permits group or other users to traverse and write requires the sticky
bit; the writer does not infer privacy from ancestor permissions. `fstatat` with
`AT_SYMLINK_NOFOLLOW` checks entry identity without opening entries for data.
Windows pins the directory and its canonical
ancestors with `FILE_LIST_DIRECTORY` access and without delete sharing.
Staging uses handle-relative creation, or exclusive creation on the pinned,
verified path if the Windows redirector does not support a relative open.
Normalized UNC paths use the same pinning and identity checks as local
volume paths; a volume GUID is preferred where available.

An initially absent target is always committed with atomic no-replace
semantics. Linux first uses a descriptor-bound `linkat` through procfs,
then removes the staging name. Where that operation is unavailable, Linux
uses `renameat2`/`RENAME_NOREPLACE`; macOS uses `renameatx_np`/`RENAME_EXCL`.
Both Windows modes rename by the original staging handle with
`SetFileInformationByHandle`; a new name does not set the replace flag.
The writer never reopens the stage by pathname or falls back to a source pathname.
Name-based commits use a random, exclusively created staging name in the
pinned directory. Those commits are not a kernel binding to the staged
handle; mutation of the protected staging name by the same user is out of
scope. If a necessary primitive, stable directory, file identity, or metadata
cannot be obtained, the writer fails closed rather than using an
unconditional move.

The writer resolves the caller's path again immediately before commit and
checks the pinned directory and the original file's identity and checked
metadata. Name-based commits also recheck the staging entry's identity.
Windows repeats the checks on every rename attempt. Mismatch aborts without
publishing the staged file. None of the rename operations compare and
replace by destination identity.
Callers must serialize competing namespace or metadata mutations for an
existing destination; revalidation detects changes observed before the
rename but cannot make the final check and rename indivisible against
an uncooperative writer.

The durable variant flushes the file before publication. Unix syncs the
pinned parent directory after publication. Windows opens the staging
handle in write-through mode and calls `FlushFileBuffers` on the same
handle again after the rename. Persistence depends on the filesystem's
write-through and flush guarantees. A post-publication sync or flush
failure reports an unconfirmed durable commit; the writer does not roll
back the published file.

On Windows, only access denied, sharing violation, and lock violation during
replacement are retried, after 50, 100, and 150 ms. Writes and flushes are
never retried. The synchronous retry delay has one signature-scoped
async-discipline allowlist entry and holds no managed lock. A failure cleans
up the temporary file; if deletion also fails, both errors are reported.
The Unix implementation uses the pinned .NET runtime's portable open flags
and native stat layout; verify those shims when upgrading .NET.

## Revision — 2026-12-19

[#81](https://github.com/intergalactive/galaxy/issues/81) replaces the Unix
ACL refusal with exact preservation. Before writing any bytes, the stage
receives the existing target's group, permission bits (`0777`), and ACL:
Linux `system.posix_acl_access` or macOS `ACL_TYPE_EXTENDED`, including
inherited flags. Linux applies the ACL and its associated mode together;
exposing the mask as ordinary group mode bits would transiently grant access.
No other extended attributes are copied. The writer refuses a target
owned by another user and fails closed if it cannot apply or verify its
metadata, including on filesystems that cannot honor Unix permissions.
It checks the stage metadata before writing and after flushing, and
includes the target ACL in commit-time revalidation. Each snapshot binds
the ACL to the target identity, mode, owner and group, without following
the final component and relative to the pinned directory. On Linux,
these are read through a file descriptor; an unreadable target can be
pinned with `O_PATH` and inspected through its procfs descriptor link.
On macOS, `getattrlistat` returns the metadata and extended security
from one lookup. This requires metadata access, not payload read access,
so mode `0000` and write-only files remain replaceable.

Unix stages are created with at most `0600` permissions, and any inherited
ACL is removed before setting the final metadata. New files are `0600`
with no ACL, and replacements of ACL-less files keep no ACL. On macOS,
an inheritable allow entry on the parent is refused unless it names only
the current user; non-inheritable entries and deny entries do not by
themselves prevent staging. The writer also refuses an unexpected inherited
grant to another principal found on the open stage: removing it could not
revoke rights already obtained through an open handle.

Windows creates both replacement and new-file stages with a protected
owner-only DACL. Replacements still receive the target DACL before any
bytes are written. New files get the Windows default DACL, derived from
the pinned parent and the current token, just before publication while
the stage remains exclusively open. The writer verifies the applied DACL
and restores the private DACL if the rename fails.

## Amendment — 2026-12-20

[#166](https://github.com/intergalactive/galaxy/issues/166) supersedes the
new-file publication sequence above. A new Windows file keeps its private
staging DACL through the rename, including every rename retry. After the
rename, the writer applies and verifies the normal creation owner (the
current token's `TokenOwner`, which can be a group rather than the user SID)
and the DACL inherited from the pinned parent in one security-descriptor
update on the same exclusive handle. The share mode alone cannot prevent
security-only opens. The combined update prevents the new owner from
obtaining implicit `WRITE_DAC` before an inherited `OWNER RIGHTS` ACE
takes effect.

The stage is created without `WRITE_DAC` or `WRITE_OWNER`. An inheritable
`OWNER RIGHTS` deny in the parent can refuse those rights at creation even
though the explicit private descriptor grants them. After verifying the
private descriptor, the writer opens a security-only handle relative to the
stage handle with an empty name. That access check uses the private
descriptor, and security-only access is not subject to the stage's
exclusive share mode. All DACL and owner updates use this handle.

If applying or verifying that security fails, the writer deletes the newly
named file by handle with POSIX disposition so the name is freed when the
writer closes its handle, even if a metadata handle stays open. If POSIX
disposition fails, the writer tries legacy disposition and reports that
immediate removal is not guaranteed, along with any cleanup error. This
is not a rename retry or a durable-flush failure. Existing-file
replacements still apply the destination DACL before writing data and do
not copy the destination owner.

## Alternatives considered

Writing in place exposes partial bytes to readers. Staging in a common
temporary directory can cross filesystems and lose atomic replacement.

## Consequences

Callers supply the destination and bytes and own parent directory creation,
locking, and any read-modify-write transaction. This writer does not change
settings, GlobalState, or launch behavior.
