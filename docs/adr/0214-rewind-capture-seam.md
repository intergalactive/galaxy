# ADR-0214: Rewind capture seam

- **Status:** Accepted
- **Date:** 2026-12-30
- **Amends:** [ADR-0186](0186-file-effect-driver.md), which recorded no
  rewind postimage after a timed-out write.

## Context

Spec 04 §14.1 to §14.3 and 08 §11.6 define opt-in file-change tracking.
With `enableFileChangeTracking` set, a root session keeps one in-memory
snapshot per root `user.message` turn. Each `create` or `edit` captures the
preimage on the turn's first write and the postimage on its last write.

The file-effect driver ([ADR-0186](0186-file-effect-driver.md)) can return
`timeout` (S08-176) while a provider write that has already opened keeps
running. ADR-0186 kept the physical-path lock until the provider settled.
It recorded neither an edit nor a rewind postimage. Without a postimage,
rewind cannot tell whether a late write changed the file.

Owner decision intergalactive/galaxy#685 settles the timed-out write case:

- An early drop includes a timed-out wait after write-open.
- At 30 s the driver returns `timeout` with S08-176 unchanged and records no
  speculative postimage.
- The staged capture and the physical-path mutex pass to the continuation.
  The path mutex is distinct from the rewind manager's operation lock. The
  operation lock is never held over provider I/O.
- After settlement, the continuation records the postimage only if it can
  verify the bytes as this write's. Otherwise it records `skipped`, and
  rewind reports `skippedCapture`.
- The in-flight count and the mutex are released exactly once on every
  outcome.
- There is no late `fileEdits`, changed result or replacement event.
- Disposal fences late callbacks. The 5 s disposal drain arrives with P04;
  see **Disposal** below. A timeout before write-open makes no mutation.

## Decision

- **Enablement.**
  - `session.create` accepts the experimental boolean
    `enableFileChangeTracking`, which defaults to `false`.
  - Tracking starts only for a root session that has a session directory.
    A subagent never tracks, even when the flag is set.
  - The session owns a memory-only `SessionRewindState`. It begins a turn
    on each root, non-ephemeral `user.message`, keyed by the event id.
- **Model.**
  - `RewindCaptureManager` keeps `FileStateSnapshot` and
    `FileCaptureRecord` values in memory.
  - Each record has `pathHash` and a preimage and postimage.
  - A state is `content`, `absent`, `symlink` or `skipped`, with
    `resolvedPath` and, when needed, `encodedPath`.
  - `resolvedPath` keeps the provider's spelling. The manager splits
    off the parent at the provider's separator, resolves the parent
    with the provider, and rejoins in the resolved parent's syntax. It never
    rewrites the path in host form, so a slash-rooted target path stays
    POSIX on a Windows host. A root parent keeps its separator (`/`
    or `C:\`).
  - Under the decision in intergalactive/galaxy#752, ordinary Unicode
    (including valid surrogate pairs) needs no `encodedPath`. Otherwise
    the record preserves native Unix bytes or Windows UTF-16 code units.
  - A content preimage records the original permission mode when the
    provider supplies it. That is not the mode of the private backup.
    Unmeasured per-file deltas are absent; initial snapshot totals are
    zero. P04.41 computes measured deltas at finalization.
  - A read-only turn produces no snapshot.
  - Each turn holds at most 500 paths. Later new paths count toward
    `omittedFileCount` and set `wasFileSetCapped`.
- **Contract.**
  - The driver depends on two internal interfaces in `Galaxy.Base.Tools`:
    `IFileChangeCapture[TFiles]` and `IFileCaptureLease`.
  - The Core manager implements them.
  - The core tier cannot name `Galaxy.Runtime` as a friend, so the shared
    contract lives one tier lower and adds no exposed surface.
- **Staging.**
  - After approval, and while it holds the path mutex, the driver stages a
    capture.
  - The manager claims the entry and the in-flight count under its
    operation lock. It then releases the lock and reads the preimage
    through the session's `IWorkspaceFiles` seam. The first write in a
    turn wins.
  - Content up to 10 MiB is copied into the session directory's backup
    store.
  - Staging faults record a skipped preimage, and the tool result does
    not change.
- **Settlement.**
  - Settlement is an extension of the write worker. It runs before the
    driver's pending work completes, so the path mutex stays held through
    capture whether the write finishes on time or late.
  - If the worker never opened the write, the lease is released unchanged.
  - If the write faulted, the capture records `skipped` (`writeFailed`).
  - Otherwise, the manager re-reads the path through the seam. It records
    the postimage only if the resolved path is unchanged and the bytes hash
    to the planned bytes. If not, it records `skipped` (`unverified`).
  - A capture fault records `skipped`. Every lease settles once, and the
    in-flight count is released once.
  - The postimage belongs to the turn that staged the capture, even after a
    later `BeginTurn`. The last write wins.
- **Timeout.**
  - The 30-second driver deadline still returns S08-176 with no committed
    edit and no event.
  - The capture stays unsettled until the provider settles. It never adds a
    late `fileEdits`, a second completion or a replacement event.
  - A second writer on the same physical path, including an alias, waits
    until the late capture has settled.
- **Restore.**
  - Restore applies the earliest preimage only while the current state
    still matches the latest recorded postimage.
  - Otherwise it reports `userModified`. A skipped capture reports
    `skippedCapture`.
  - Restore is a minimal internal seam for later rewind work.
- **Disposal.** Session disposal fences the manager immediately. It does
  not wait for in-flight captures. Fenced captures still release their
  count but publish nothing.
  - `RewindCaptureManager.DisposeAsync` waits up to 5 s on the injected
    clock for in-flight captures and then fences. Session disposal does
    not call it yet: `LiveSession.Dispose` is synchronous, and blocking
    it on the drain would be sync-over-async on the disposal path. The
    drain is wired in with P04.
- **Backup files.**
  - Under intergalactive/galaxy#752, the store descends from the filesystem
    root without following links and verifies the private session
    directory on its open handle. It pins that anchor once for the store's
    lifetime. Descents, directory creation, blob opens and publication are
    relative to held directory handles, never reconstructed path names.
  - On Unix, the store resolves the session directory's parent with
    `realpath` before pinning the anchor (intergalactive/galaxy#806).
    This accepts symlinked ancestors such as macOS `/var` while still
    opening every resolved component and the session directory itself
    without following links.
  - Linux and macOS use `openat`/`mkdirat`-style operations. Directories
    are owner-only (`0700`); blobs are staged privately (`0600`) and
    renamed into place.
  - Windows opens entries without following reparse points, checks the
    opened directory identities against relative reopens, and requires a
    private owner DACL. File creation and rename have no path fallback.
    If the filesystem cannot supply these guarantees, the capture is
    skipped without changing the tool result.

### Interim choices

The following choices fill gaps in the specification. Each one is interim
until the specification says otherwise.

- **Enablement.**
  - Steering `user.message` deliveries do not begin turns.
  - Nothing is captured without a session directory, which requires
    infinite sessions, or before the first turn.
  - `session.resume` does not accept the flag.
- **Timing.**
  - `omittedFileCount` is counted at staging time.
  - A staging or verification read has its own 30 s deadline. A staging
    timeout gives a skipped preimage.
- **Restore.** A minimal restore precedes the full rewind operation.

## Alternatives Considered

- **Keep ADR-0186's no-postimage rule.** A timed-out write would leave every
  late success as `skipped`. Rewind could not restore a file that the tool
  actually changed. The owner decision rejected this.
- **Record the planned bytes at the timeout.** A speculative postimage
  would be wrong for a failed or partial write and could let rewind
  overwrite a user's later change.
- **Hold the operation lock across capture I/O.** A hung provider would
  block every other session capture and disposal. The path mutex already
  serializes writers on the same file.
- **Expose the manager to `Galaxy.Runtime` directly.** This needs a
  non-core friend of the core tier, which the exposure rules forbid.

## Consequences

- A late write that settles cleanly is rewindable against its original
  turn, without changing the tool result or the event stream.
- A writer on a path with a hung timed-out write waits longer, until the
  capture completes. This is bounded by the verification deadline.
- Snapshot persistence (`index.json`, `tracking.json`, blobs on disk for
  resume), S04-018 and the 5 s disposal drain (P04) come later. Shell
  write sets come later.
