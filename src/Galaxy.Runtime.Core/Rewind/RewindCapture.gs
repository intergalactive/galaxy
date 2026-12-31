package Galaxy.Runtime.Core

import Galaxy.Base.IO
import Galaxy.Base.Tools
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Security.Cryptography
import System.Text
import System.Threading
import System.Threading.Tasks

internal enum FileStateKind { Content, Absent, Symlink, Skipped }

// A lossless native spelling for a path that is not valid Unicode (04 §14.2).
internal data class EncodedNativePath(Encoding string, Value string)

internal data class FileState(Kind FileStateKind, ContentHash string? = nil, BackupFile string? = nil,
                              Size int64? = nil, ResolvedPath string? = nil, EncodedPath EncodedNativePath? = nil,
                              Target string? = nil, Reason string? = nil, Mode UnixFileMode? = nil) {
    shared {
        internal let Absent FileState = FileState(FileStateKind.Absent)
        internal func Skipped(reason string) FileState -> FileState(FileStateKind.Skipped, Reason: reason)
    }
}

internal data class FileCaptureRecord(Path string, PathHash string, Preimage FileState, Postimage FileState?,
                                      LinesAdded int64? = nil, LinesRemoved int64? = nil)

internal data class FileStateSnapshot(SnapshotId string, EventId string, UserMessage string, Timestamp DateTimeOffset,
                                      Files ImmutableArray[FileCaptureRecord], BackupFiles ImmutableArray[string],
                                      FileCount int32, LinesAdded int64, LinesRemoved int64,
                                      WasFileSetCapped bool, OmittedFileCount int32?)

internal enum FileRestoreStatus { Restored, SkippedCapture, UserModified, Failed }

internal data class FileRestoreOutcome(Path string, Status FileRestoreStatus)

internal interface IRewindBackupStore {
    func Write(contentHash string, bytes []uint8);
    func TryRead(contentHash string, maxBytes int32) ([]uint8)?;
}

// Backups live in the session directory, never in the user's working tree.
internal sealed class RewindBackupStore(sessionDirectory string) : IRewindBackupStore, IDisposable {
    private let files RewindBackupFiles = RewindBackupFiles(sessionDirectory, []string{"rewind-file-snapshots", "backups"})

    public func Write(contentHash string, bytes []uint8) { files.Write(contentHash, bytes) }
    public func TryRead(contentHash string, maxBytes int32) ([]uint8)? -> files.TryRead(contentHash, maxBytes)
    public func Dispose() { files.Dispose() }
}

internal sealed class RewindTurn(eventId string, userMessage string) {
    internal let EventId string = eventId
    internal let UserMessage string = userMessage
    internal let SnapshotId string = Guid.NewGuid().ToString("N")
    internal let Entries Dictionary[string, RewindCaptureEntry] = Dictionary[string, RewindCaptureEntry](StringComparer.Ordinal)
    internal let Order List[RewindCaptureEntry] = List[RewindCaptureEntry]()
    internal let Omitted HashSet[string] = HashSet[string](StringComparer.Ordinal)
}

internal sealed class RewindCaptureEntry(path string, files IWorkspaceFiles) {
    internal let Path string = path
    internal let Files IWorkspaceFiles = files
    internal var Preimage FileState? = nil
    internal var Postimage FileState? = nil
}

// Tool-path capture (04 §14.3). The operation lock guards only in-memory state and is never held over provider I/O.
internal sealed class RewindCaptureManager(backups IRewindBackupStore, clock TimeProvider)
    : IFileChangeCapture[IWorkspaceFiles] {
    internal const MaxFiles int32 = 500
    internal const MaxBackupBytes int32 = 10 * 1024 * 1024
    private let operationLock object = Object()
    private let turns List[RewindTurn] = List[RewindTurn]()
    private var active RewindTurn? = nil
    private var inFlight int32
    private var drained TaskCompletionSource? = nil
    private var fenced bool

    internal prop InFlight int32 { get { lock operationLock { return inFlight } } }
    internal prop IsFenced bool { get { lock operationLock { return fenced } } }
    internal var StagingTimeout TimeSpan = TimeSpan.FromSeconds(30)
    internal var DisposeTimeout TimeSpan = TimeSpan.FromSeconds(5)

    // A later turn never inherits captures that are still settling for an earlier one.
    internal func BeginTurn(eventId string, userMessage string) {
        lock operationLock {
            if fenced { return }
            let turn = RewindTurn(eventId, userMessage)
            turns.Add(turn)
            active = turn
        }
    }

    // Claims a capture for one planned write: first write wins for the preimage.
    public async func StageAsync(path string, files IWorkspaceFiles, token CancellationToken) Task[IFileCaptureLease?] {
        var turn RewindTurn? = nil
        var entry RewindCaptureEntry? = nil
        var fresh = false
        lock operationLock {
            if fenced { return nil }
            guard let current = active else { return nil }
            turn = current
            if current.Entries.TryGetValue(path, out let existing) {
                entry = existing
            } else if current.Entries.Count >= MaxFiles {
                let _ = current.Omitted.Add(path)
                return nil
            } else {
                let created = RewindCaptureEntry(path, files)
                current.Entries.Add(path, created)
                current.Order.Add(created)
                entry = created
                fresh = true
            }
            inFlight++
            if inFlight == 1 { drained = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously) }
        }
        let lease = FileCaptureLease(this, turn!!, entry!!, fresh)
        if fresh {
            var preimage FileState = FileState.Skipped("unreadable")
            try { preimage = await InspectBoundedAsync(files, path, true, token).ConfigureAwait(false) }
            catch (Exception) {}
            lock operationLock { entry!!.Preimage = preimage }
        }
        return lease
    }

    // Waits for in-flight captures, then returns one snapshot per root turn that changed files.
    internal async func ReadSnapshotsAsync(token CancellationToken) Task[ImmutableArray[FileStateSnapshot]] {
        while true {
            var wait Task? = nil
            lock operationLock {
                if inFlight == 0 {
                    let builder = ImmutableArray.CreateBuilder[FileStateSnapshot]()
                    for turn in turns {
                        if let snapshot = Snapshot(turn) { builder.Add(snapshot) }
                    }
                    return builder.ToImmutable()
                }
                wait = drained!!.Task
            }
            await wait!!.WaitAsync(token).ConfigureAwait(false)
        }
    }

    // Disposal waits a bounded time, then fences incomplete captures from publication.
    internal async func DisposeAsync() Task {
        var wait Task? = nil
        lock operationLock {
            if inFlight != 0 { wait = drained!!.Task }
        }
        if let draining = wait { await WaitDrainedAsync(draining).ConfigureAwait(false) }
        Fence()
    }

    private async func WaitDrainedAsync(draining Task) Task {
        try { await draining.WaitAsync(DisposeTimeout, clock).ConfigureAwait(false) }
        catch (TimeoutException) {}
    }

    internal func Fence() {
        lock operationLock {
            fenced = true
            active = nil
        }
        if let disposable = backups as IDisposable { disposable.Dispose() }
    }

    // Interim restore of the captured suffix that starts at eventId; the full rewind algorithm is separate.
    internal async func RestoreAsync(eventId string, token CancellationToken) Task[ImmutableArray[FileRestoreOutcome]] {
        let _ = await ReadSnapshotsAsync(token).ConfigureAwait(false)
        let plans = List[(RewindCaptureEntry, FileState?, FileState?)]()
        lock operationLock {
            let start = turns.FindIndex(turn -> turn.EventId == eventId)
            if start < 0 { return ImmutableArray[FileRestoreOutcome].Empty }
            let first = Dictionary[string, int32](StringComparer.Ordinal)
            for i in start ... turns.Count {
                for entry in turns[i].Order {
                    if first.TryGetValue(entry.Path, out let index) {
                        let (initial, preimage, _) = plans[index]
                        plans[index] = (initial, preimage, entry.Postimage)
                    } else {
                        first.Add(entry.Path, plans.Count)
                        plans.Add((entry, entry.Preimage, entry.Postimage))
                    }
                }
            }
        }
        let outcomes = ImmutableArray.CreateBuilder[FileRestoreOutcome]()
        for plan in plans {
            let (entry, preimage, postimage) = plan
            let status = await RestoreOneAsync(entry, preimage, postimage, token).ConfigureAwait(false)
            outcomes.Add(FileRestoreOutcome(entry.Path, status))
        }
        return outcomes.ToImmutable()
    }

    private async func RestoreOneAsync(entry RewindCaptureEntry, preimage FileState?, postimage FileState?,
                                      token CancellationToken) Task[FileRestoreStatus] {
        if preimage == nil || postimage == nil || preimage.Kind == FileStateKind.Skipped ||
            postimage.Kind == FileStateKind.Skipped { return FileRestoreStatus.SkippedCapture }
        try {
            let current = await InspectBoundedAsync(entry.Files, entry.Path, false, token).ConfigureAwait(false)
            if !SameState(current, postimage) { return FileRestoreStatus.UserModified }
            if preimage.Kind == FileStateKind.Absent {
                await entry.Files.DeleteAsync(entry.Path, token).ConfigureAwait(false)
                return FileRestoreStatus.Restored
            }
            guard let hash = preimage.ContentHash else { return FileRestoreStatus.SkippedCapture }
            guard let backup = preimage.BackupFile else { return FileRestoreStatus.SkippedCapture }
            guard let bytes = backups.TryRead(backup, MaxBackupBytes) else { return FileRestoreStatus.SkippedCapture }
            if Hash(bytes) != hash { return FileRestoreStatus.SkippedCapture }
            await using let output = await entry.Files.OpenWriteAsync(entry.Path, true, token).ConfigureAwait(false)
            await output.WriteAsync(bytes.AsMemory(), token).ConfigureAwait(false)
            await output.FlushAsync(token).ConfigureAwait(false)
            return FileRestoreStatus.Restored
        } catch (OperationCanceledException) when token.IsCancellationRequested {
            rethrow
        } catch (Exception) {
            return FileRestoreStatus.Failed
        }
    }

    // Reads the target's current state through the execution seam on the clock's deadline.
    internal async func InspectBoundedAsync(files IWorkspaceFiles, path string, stage bool,
                                           token CancellationToken) Task[FileState] {
        using let deadline = CancellationTokenSource(StagingTimeout, clock)
        using let linked = CancellationTokenSource.CreateLinkedTokenSource(token, deadline.Token)
        let cancellation = linked.Token
        // A provider can block before it returns a task; the abandoned read cannot publish into this capture.
        let work = Task.Run[FileState](() -> InspectAsync(files, path, stage, cancellation), cancellation)
        ObserveAbandoned(work)
        return await AwaitBoundedAsync(work, cancellation, deadline.Token, token).ConfigureAwait(false)
    }

    private async func AwaitBoundedAsync(work Task[FileState], cancellation CancellationToken,
                                        deadline CancellationToken, token CancellationToken) Task[FileState] {
        try {
            return await work.WaitAsync(cancellation).ConfigureAwait(false)
        } catch (OperationCanceledException) when deadline.IsCancellationRequested && !token.IsCancellationRequested {
            return FileState.Skipped("timeout")
        }
    }

    // A read abandoned at the deadline still has its fault observed.
    private func ObserveAbandoned(work Task) {
        work.ConfigureAwait(false).GetAwaiter().OnCompleted(() -> { let _ = work.Exception })
    }

    private async func InspectAsync(files IWorkspaceFiles, path string, stage bool, token CancellationToken) Task[FileState] {
        let stat = await files.StatAsync(path, token).ConfigureAwait(false)
        let resolved = await ResolvedPathAsync(files, path, token).ConfigureAwait(false)
        if stat == nil { return FileState(FileStateKind.Absent, ResolvedPath: resolved) }
        let encoded = Encode(path)
        if stat.Kind == WorkspaceEntryKind.Link {
            let target = await files.ReadLinkAsync(path, token).ConfigureAwait(false)
            if target == nil { return FileState.Skipped("unreadable") }
            let content = await ReadAsync(files, path, false, token).ConfigureAwait(false)
            if content == nil { return FileState(FileStateKind.Symlink, ResolvedPath: resolved, EncodedPath: encoded, Target: target) }
            let hash = Hash(content)
            if stage { backups.Write(hash, content) }
            return FileState(FileStateKind.Symlink, hash, if stage { hash } else { nil }, int64(content.Length),
                resolved, encoded, target)
        }
        if stat.Kind != WorkspaceEntryKind.File { return FileState.Skipped("unsupported") }
        if stat.Length != nil && stat.Length.Value > MaxBackupBytes { return FileState.Skipped("tooLarge") }
        guard let bytes = await ReadAsync(files, path, true, token).ConfigureAwait(false) else {
            return FileState.Skipped("tooLarge")
        }
        let hash = Hash(bytes)
        if stage { backups.Write(hash, bytes) }
        return FileState(FileStateKind.Content, hash, if stage { hash } else { nil }, int64(bytes.Length), resolved, encoded,
            Mode: if stage { stat.PermissionMode } else { nil })
    }

    private async func ResolvedPathAsync(files IWorkspaceFiles, path string, token CancellationToken) Task[string?] {
        let split = SeparatorIndex(path)
        if split < 0 || split == path.Length - 1 { return nil }
        let separator = path[split]
        // A root parent keeps its separator: "/" or "C:\", never the drive-relative "C:".
        let root = split == 0 || (WindowsSpelling(path) && path[split - 1] == ':')
        try {
            let physical = await files.RealPathAsync(path.Substring(0, if root { split + 1 } else { split }), token)
                .ConfigureAwait(false)
            let name = path.Substring(split + 1)
            let physicalSplit = SeparatorIndex(physical)
            if physicalSplit == physical.Length - 1 && physicalSplit >= 0 { return physical + name }
            let nativeSeparator = if physicalSplit >= 0 { physical[physicalSplit] } else { separator }
            return physical + nativeSeparator + name
        } catch (OperationCanceledException) when token.IsCancellationRequested {
            rethrow
        } catch (Exception) {
            return nil
        }
    }

    // Returns nil when the content is over the backup limit.
    private async func ReadAsync(files IWorkspaceFiles, path string, noFollow bool, token CancellationToken) Task[([]uint8)?] {
        await using let input = await OpenAsync(files, path, noFollow, token).ConfigureAwait(false)
        using let output = MemoryStream()
        let buffer = GC.AllocateUninitializedArray[uint8](65536)
        while true {
            let count = await input.ReadAsync(buffer.AsMemory(), token).ConfigureAwait(false)
            if count == 0 { return output.ToArray() }
            if count > int64(MaxBackupBytes) - output.Length { return nil }
            output.Write(buffer, 0, count)
        }
    }

    private async func OpenAsync(files IWorkspaceFiles, path string, noFollow bool, token CancellationToken) Task[Stream] {
        if noFollow {
            if let guarded = files as IWorkspaceNoFollowReads {
                return await guarded.OpenRegularReadNoFollowAsync(path, token).ConfigureAwait(false)
                    ?? throw IOException("The capture target is not a regular file.")
            }
        }
        return await files.OpenReadAsync(path, token).ConfigureAwait(false)
    }

    internal func Complete(turn RewindTurn, entry RewindCaptureEntry, fresh bool, postimage FileState?, unchanged bool) {
        var signal TaskCompletionSource? = nil
        lock operationLock {
            // A fenced manager only releases the count; it never publishes a late capture.
            if !fenced {
                if unchanged {
                    if fresh && entry.Postimage == nil && turn.Entries.Remove(entry.Path) { let _ = turn.Order.Remove(entry) }
                } else {
                    entry.Postimage = postimage
                }
            }
            inFlight--
            if inFlight == 0 {
                signal = drained
                drained = nil
            }
        }
        signal?.TrySetResult()
    }

    private func Snapshot(turn RewindTurn) FileStateSnapshot? {
        if turn.Order.Count == 0 { return nil }
        let files = ImmutableArray.CreateBuilder[FileCaptureRecord](turn.Order.Count)
        let backupFiles = SortedSet[string](StringComparer.Ordinal)
        for entry in turn.Order {
            let preimage = entry.Preimage ?? FileState.Skipped("unreadable")
            files.Add(FileCaptureRecord(entry.Path, PathHash(entry.Path), preimage, entry.Postimage))
            if let backup = preimage.BackupFile { let _ = backupFiles.Add(backup) }
        }
        let omitted = turn.Omitted.Count
        return FileStateSnapshot(turn.SnapshotId, turn.EventId, turn.UserMessage, clock.GetUtcNow(), files.MoveToImmutable(),
            backupFiles.ToImmutableArray(), turn.Order.Count, 0L, 0L, omitted > 0, if omitted > 0 { omitted } else { nil })
    }

    shared {
        internal func PathHash(path string) string {
            try {
                let encoded = Encode(path)
                let bytes = if encoded == nil { Encoding.UTF8.GetBytes(path) } else { Convert.FromBase64String(encoded.Value) }
                return Hash(bytes).Substring(0, 32)
            } catch (IOException) {
                // A skipped record can still name malformed provider input.
                return Hash(WideBytes(path)).Substring(0, 32)
            }
        }

        internal func Hash(bytes []uint8) string -> Convert.ToHexStringLower(SHA256.HashData(bytes))

        internal func SameState(current FileState, recorded FileState) bool ->
            current.Kind == recorded.Kind && current.ContentHash == recorded.ContentHash &&
            current.Target == recorded.Target &&
            (recorded.ResolvedPath == nil || current.ResolvedPath == recorded.ResolvedPath)

        // Splits in the provider's spelling, not the host's: a slash-rooted target path stays POSIX on a Windows host.
        private func SeparatorIndex(path string) int32 ->
            if WindowsSpelling(path) { path.LastIndexOfAny([]char{'/', '\\'}) } else { path.LastIndexOf('/') }

        private func WindowsSpelling(path string) bool ->
            path.StartsWith('\\') || (path.Length >= 2 && char.IsAsciiLetter(path[0]) && path[1] == ':')

        // Unix providers can represent an undecodable byte 0x80–0xFF as U+DC80–U+DCFF.
        private func Encode(path string) EncodedNativePath? {
            for i in 0 ... path.Length {
                let c = path[i]
                if Char.IsHighSurrogate(c) && i + 1 < path.Length && Char.IsLowSurrogate(path[i + 1]) { continue }
                if Char.IsLowSurrogate(c) && i > 0 && Char.IsHighSurrogate(path[i - 1]) { continue }
                if Char.IsSurrogate(c) {
                    if !WindowsSpelling(path) { return EncodeUnixBytes(path) }
                    return EncodedNativePath("windowsWide", Convert.ToBase64String(WideBytes(path)))
                }
            }
            return nil
        }

        private func WideBytes(path string) []uint8 {
            let units = GC.AllocateArray[uint8](path.Length * 2)
            for i in 0 ... path.Length {
                units[2 * i] = uint8(int32(path[i]) & 0xFF)
                units[2 * i + 1] = uint8(int32(path[i]) >> 8)
            }
            return units
        }

        private func EncodeUnixBytes(path string) EncodedNativePath {
            let utf8 = UTF8Encoding(false, true)
            using let bytes = MemoryStream()
            var start = 0
            for i in 0 ... path.Length {
                let c = int32(path[i])
                if Char.IsHighSurrogate(path[i]) && i + 1 < path.Length && Char.IsLowSurrogate(path[i + 1]) { continue }
                if Char.IsLowSurrogate(path[i]) && i > 0 && Char.IsHighSurrogate(path[i - 1]) { continue }
                if !Char.IsSurrogate(path[i]) { continue }
                if c < 0xDC80 || c > 0xDCFF { throw IOException("The provider path has no lossless Unix spelling.") }
                bytes.Write(utf8.GetBytes(path.Substring(start, i - start)))
                bytes.WriteByte(uint8(c - 0xDC00))
                start = i + 1
            }
            bytes.Write(utf8.GetBytes(path.Substring(start)))
            return EncodedNativePath("unixBytes", Convert.ToBase64String(bytes.ToArray()))
        }
    }
}

// One staged write. Each settlement method releases the in-flight count exactly once.
internal sealed class FileCaptureLease(manager RewindCaptureManager, turn RewindTurn, entry RewindCaptureEntry, fresh bool)
    : IFileCaptureLease {
    private var settled int32

    internal prop Turn RewindTurn -> turn

    // The write never started, so the file was not changed by this attempt.
    public func ReleaseUnchanged() {
        if Interlocked.Exchange(ref settled, 1) == 0 { manager.Complete(turn, entry, fresh, nil, true) }
    }

    public func Skip(reason string) {
        if Interlocked.Exchange(ref settled, 1) == 0 { manager.Complete(turn, entry, fresh, FileState.Skipped(reason), false) }
    }

    // Records the postimage only when the committed bytes equal the planned bytes at the staged physical path.
    public async func RecordVerifiedAsync(expected []uint8) Task {
        if Volatile.Read(in settled) != 0 { return }
        var postimage FileState = FileState.Skipped("unverified")
        try {
            let current = await manager.InspectBoundedAsync(entry.Files, entry.Path, false, CancellationToken.None)
                .ConfigureAwait(false)
            let preimage = entry.Preimage
            let samePath = preimage == nil || preimage.ResolvedPath == nil || current.ResolvedPath == preimage.ResolvedPath
            let committed = (current.Kind is FileStateKind.Content or FileStateKind.Symlink) &&
                current.ContentHash == RewindCaptureManager.Hash(expected)
            let staged = preimage ?? FileState.Absent
            let sameLink = current.Kind != FileStateKind.Symlink ||
                (staged.Kind == FileStateKind.Symlink && staged.Target == current.Target)
            if samePath && committed && sameLink { postimage = current }
        } catch (Exception) {
            postimage = FileState.Skipped("unverified")
        } finally {
            if Interlocked.Exchange(ref settled, 1) == 0 { manager.Complete(turn, entry, fresh, postimage, false) }
        }
    }
}
