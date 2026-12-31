# ADR-0053: Advisory file locks and GlobalState

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

Configuration mutations must preserve concurrent edits without changing
launch roots or loading settings layers. Publication uses the existing
[atomic writer](0032-shared-atomic-file-writer.md).

## Decision

- The process-wide, reference-counted lock registry uses the resolved target
  pathname, including resolved parent symlinks. Unix compares ordinally;
  Windows uses a canonical volume/parent path and case-insensitive comparison.
  The key is a pathname, not an inode: atomic replacement changes the inode,
  and replacing one hard link does not replace the others. A waiter has a
  five-second budget, driven by the runtime clock.
- Settings and GlobalState writers hold an exclusive lease on the resolved
  target's `.lock` sidecar from before the fresh read through publication
  and cache refresh. Unix holds `flock(LOCK_EX | LOCK_NB)` on the
  open file; Windows opens it without sharing. The runtime leaves the sidecar
  in place so waiters cannot lock separate files across an unlink. On Unix,
  disposal explicitly unlocks before closing so a descriptor temporarily
  inherited by a spawning process cannot prolong the lease. Closing still
  releases the lease when the last descriptor goes away, including after
  process exit. There is no PID, timestamp, expiry, or stale-file deletion.
  Unsupported paths fail immediately. Actual contention retries at 50 ms
  intervals for up to five seconds, independently of the in-process budget.
- Transactions parse JSONC, preserve unknown keys, and publish plain
  two-space JSON with a final LF. A multi-key edit publishes one object;
  separate successful edits are never rolled back. Whole-file replacement
  requires the exact snapshot for the same file. Per-key guards compare
  presence/value and a mutation revision. Even same-value writes change the
  revision. Local writes invalidate only the touched keys' guards. A changed
  sidecar revision from another process or an observed external byte change
  invalidates all guards on that file.
- Values follow JavaScript JSON semantics: IEEE 754 doubles use `JSON.stringify` formatting, so integers above `2^53` can lose precision and non-finite numbers become `null`, matching the reference implementation.
- JSON strings and member names preserve escaped isolated UTF-16 code units.
  Settings lookup compares member names as UTF-16 code units, so an unknown
  member cannot prevent looking up a known name with the same prefix.
  Settings validation still rejects unknown members of closed objects; an
  unrelated write preserves those members on disk without making them effective.
- The writer receives the original path, the resolved target under lease,
  and the state read from that target: absence, or an identity and bytes
  captured from the same open file. It refuses to follow a retargeted path and
  rechecks the baseline and destination before publication, including on each
  Windows rename retry. On Unix, the fresh read opens the resolved path
  directly so its parent need only be searchable. The recheck opens
  relative to the pinned directory and verifies identity. Both avoid
  following the last symlink or blocking on a FIFO and check the open
  file's type before reading. Windows reads share read, write,
  and delete access. The transaction's fresh read retries Windows sharing
  and lock violations up to three times after 50, 100, and 150 ms on the
  injected clock.
- GlobalState lives at `<data-dir>/config.json`. It normalizes known keys,
  keeps unrecognized keys, and drops invalid known keys from the returned
  view. An ambiguous spelling collision is reported as invalid rather than
  selecting a winner. Malformed files read as an empty view; writes never
  publish a salvaged or malformed object, even to repair it. The user can fix
  the file in an editor. The in-process cache is keyed by resolved path and
  reuses immutable parsed snapshots for unchanged observations. Loading, disk
  writes and cache refresh use the same per-file lock. No file is loaded or
  created at embedded host startup.
- The read-only config section routes each key to one explicitly declared
  owner, without fall-through on absence or JSON null. It can carry the
  selected secret-store capability without exposing any credentials itself.
  User-scope mutation targets the first named config source; no data-dir
  fallback is allowed.

## Revision — 2026-12-19

On macOS, the lease follows the parent inheritance check described in the
[#81 revision to ADR-0032](0032-shared-atomic-file-writer.md#revision--2026-12-19).
It removes safe inherited entries from a temporary sibling before publishing
the sidecar with an atomic no-replace rename. A competing writer opens the
winner instead of replacing its inode. Existing sidecars with extended ACLs
are still refused.

## Revision — 2026-12-31

The existing sidecar stores an opaque 16-byte revision token. Under the
exclusive lease, a writer generates and flushes a new token before publishing
the JSON with the unchanged atomic writer. A failed publication may therefore
invalidate receipts conservatively; it cannot publish new data under the old
token. The token does not change lock ownership, permissions, or lifetime.

Reads try once to lock an existing sidecar for the observation without
creating it or waiting for another process. A busy, unreadable, or malformed
sidecar still permits reading values but does not yield a usable mutation
receipt. A missing or empty sidecar has no token, so observations rely on
the identity and bytes of the target. Observations also check identity when
a token is present: an older writer can acquire the lease and atomically
replace the target without changing the token. On publication, the cache
records the identity of the staged file that became the destination rather
than reopening the path after commit.

## Update — Windows fresh reads (2026-12-31)

Windows first opens the resolved file with `FILE_FLAG_OPEN_REPARSE_POINT`
and checks its attributes and tag before reading any bytes. It rejects
directories and name-surrogate reparse points (such as symbolic links and
junctions). Commit-time baseline checks report a name surrogate as a changed
destination. For ordinary files, identity and bytes come from the one
handle, so an atomic replacement after the open does not invalidate the read.
For other reparse tags, Windows reopens the file without that flag to let
the owning filter handle the read. It reads from the second handle only
if its volume and file ID match the first; a mismatch or disappearance is
reported as a changed destination. An initially missing file returns no
baseline.
Callers such as the replay reader still resolve intentional symlinks before
opening the resolved file. This hardens the read within the existing
[ADR-0032 threat model](0032-shared-atomic-file-writer.md#threat-model);
hostile same-user namespace changes remain out of scope.

## Open items

- Windows 8.3 aliases are tracked in [#148](https://github.com/intergalactive/galaxy/issues/148).
- Socket ownership and temporary-directory fallback belong with the listener.

## Alternatives considered

PID/timestamp sidecars need a stale-break protocol and can create overlapping
owners. File identity is not stable across atomic rename. Persisting revision
markers would change the file format and require interoperability with user
editors. A cache without fresh read-before-mutate could erase unseen changes.
Writing directly to the resolved path would miss a retargeted alias, and
re-resolving without binding the result could overwrite an unread referent.

## Consequences

The sidecars survive normal shutdown; their token is not application data.
Cooperating processes must not unlink or replace them. The transactions
remain advisory: an editor that bypasses the lease is not serialized, and the
last check and rename are not one indivisible operation. Settings schema and
layering, secret backends, plugin-specific validation and model-selection
ownership markers are not implemented here.
