package Galaxy.Base.Tests.Protocol

import Galaxy.Base.IO
import Galaxy.Base.Time
import Galaxy.Base.Tools
import Galaxy.Runtime.Core
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

public class RewindCaptureTests {
    private const BackupCapBytes int32 = 10 * 1024 * 1024
    private let token CancellationToken = CancellationToken.None

    @Fact
    public async func CappedTurnCountsOmittedPathsAndReadOnlyTurnsHaveNoSnapshot() Task {
        let files = MemoryFiles()
        let manager = RewindCaptureManager(MemoryBackups(), ManualTimeProvider())
        manager.BeginTurn("turn-1", "write many")
        for i in 0 ... RewindCaptureManager.MaxFiles + 1 {
            let path = "/work/file-$i"
            guard let lease = await manager.StageAsync(path, files, token) else {
                Assert.Equal(RewindCaptureManager.MaxFiles, i)
                continue
            }
            let bytes = Encoding.UTF8.GetBytes("v$i")
            files.Put(path, bytes)
            await lease.RecordVerifiedAsync(bytes)
        }
        manager.BeginTurn("turn-2", "read only")
        manager.BeginTurn("turn-3", "unchanged write")
        let unchanged = (await manager.StageAsync("/work/file-0", files, token))!!
        unchanged.ReleaseUnchanged()

        let snapshot = Assert.Single(await manager.ReadSnapshotsAsync(token))
        Assert.Equal("turn-1", snapshot.EventId)
        Assert.Equal("write many", snapshot.UserMessage)
        Assert.Equal(RewindCaptureManager.MaxFiles, snapshot.FileCount)
        Assert.True(snapshot.WasFileSetCapped)
        Assert.Equal(1, snapshot.OmittedFileCount)
        let first = snapshot.Files[0]
        Assert.Equal(FileStateKind.Absent, first.Preimage.Kind)
        Assert.Equal(FileStateKind.Content, first.Postimage!!.Kind)
        Assert.Equal(32, first.PathHash.Length)
        Assert.Equal("/work/file-0", first.Postimage!!.ResolvedPath)
        Assert.Null(first.LinesAdded)
        Assert.Null(first.LinesRemoved)
        Assert.Equal(0, manager.InFlight)
    }

    @Fact
    public async func ResolvedPathsKeepTheProviderSpellingOnEveryHost() Task {
        let paths = []string{"/a", "/work/a", "C:\\a", "C:\\work\\a", "C:/work/b"}
        let expected = []string{"/a", "/native\\name/a", "C:\\a", "C:\\work\\a", "D:\\Native\\b"}
        let files = MemoryFiles()
        files.Alias("/work", "/native\\name")
        files.Alias("C:/work", "D:\\Native")
        let manager = RewindCaptureManager(MemoryBackups(), ManualTimeProvider())
        manager.BeginTurn("turn-1", "spellings")
        for path in paths {
            let lease = (await manager.StageAsync(path, files, token))!!
            files.Put(path, path)
            await lease.RecordVerifiedAsync(Encoding.UTF8.GetBytes(path))
        }
        let snapshot = Assert.Single(await manager.ReadSnapshotsAsync(token))
        Assert.Equal(expected, snapshot.Files.Select(file -> file.Postimage!!.ResolvedPath!!).ToArray())
    }

    @Fact
    public async func EncodedPathsPreserveOnlyNonUnicodeNativeNames() Task {
        let files = MemoryFiles()
        let manager = RewindCaptureManager(MemoryBackups(), ManualTimeProvider())
        manager.BeginTurn("turn-1", "spellings")
        let paths = []string{"/😀", "C:\\😀", "/" + char(0xDCFF), "C:\\" + char(0xD800)}
        for path in paths {
            files.Put(path, "before")
            let lease = (await manager.StageAsync(path, files, token))!!
            files.Put(path, "after")
            await lease.RecordVerifiedAsync(Encoding.UTF8.GetBytes("after"))
        }
        let records = Assert.Single(await manager.ReadSnapshotsAsync(token)).Files
        let unix = EncodedNativePath("unixBytes", Convert.ToBase64String([]uint8{0x2F, 0xFF}))
        let windows = EncodedNativePath("windowsWide",
            Convert.ToBase64String([]uint8{0x43, 0, 0x3A, 0, 0x5C, 0, 0, 0xD8}))
        for i in 0 ... records.Length {
            let expected = if i == 2 { unix } else if i == 3 { windows } else { nil }
            Assert.Equal(expected, records[i].Preimage.EncodedPath)
            Assert.Equal(expected, records[i].Postimage!!.EncodedPath)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func PreimagesOverTheBackupCapAreSkippedAsTooLarge(unknownLength bool) Task {
        let files = MemoryFiles()
        files.UnknownLength = unknownLength
        let backups = MemoryBackups()
        let atCap = GC.AllocateUninitializedArray[uint8](BackupCapBytes)
        Array.Fill(atCap, uint8('a'))
        let overCap = GC.AllocateUninitializedArray[uint8](BackupCapBytes + 1)
        Array.Fill(overCap, uint8('b'))
        files.Put("/work/at-cap", atCap)
        files.Put("/work/over-cap", overCap)
        let manager = RewindCaptureManager(backups, ManualTimeProvider())
        manager.BeginTurn("turn-1", "edit large files")
        for path in []string{"/work/at-cap", "/work/over-cap"} {
            let lease = (await manager.StageAsync(path, files, token))!!
            files.Put(path, "small")
            await lease.RecordVerifiedAsync(Encoding.UTF8.GetBytes("small"))
        }
        // A known length rejects before reading; an unknown one stops the read at the cap.
        Assert.Equal(if unknownLength { 2 } else { 1 }, files.Calls.Count(call -> call == "read-no-follow:/work/over-cap"))

        let snapshot = Assert.Single(await manager.ReadSnapshotsAsync(token))
        let kept = snapshot.Files[0].Preimage
        Assert.Equal(FileStateKind.Content, kept.Kind)
        Assert.Equal(int64(BackupCapBytes), kept.Size)
        Assert.Equal([]string{RewindCaptureManager.Hash(atCap)}, backups.Names)
        Assert.Equal(FileState.Skipped("tooLarge"), snapshot.Files[1].Preimage)
        Assert.Equal(FileStateKind.Content, snapshot.Files[1].Postimage!!.Kind)

        let outcomes = await manager.RestoreAsync("turn-1", token)
        Assert.Equal([]FileRestoreOutcome{
            FileRestoreOutcome("/work/at-cap", FileRestoreStatus.Restored),
            FileRestoreOutcome("/work/over-cap", FileRestoreStatus.SkippedCapture)
        }, outcomes)
        Assert.Equal(int64(BackupCapBytes), files.Length("/work/at-cap"))
        Assert.Equal("small", files.Text("/work/over-cap"))
    }

    @Fact
    public async func PreimageIsFirstWriteAndPostimageIsLastWrite() Task {
        let files = MemoryFiles()
        let backups = MemoryBackups()
        files.Put("/work/a", "one")
        let manager = RewindCaptureManager(backups, ManualTimeProvider())
        manager.BeginTurn("turn-1", "edit")
        for text in []string{"two", "three"} {
            let lease = (await manager.StageAsync("/work/a", files, token))!!
            files.Put("/work/a", text)
            await lease.RecordVerifiedAsync(Encoding.UTF8.GetBytes(text))
        }
        let record = Assert.Single(Assert.Single(await manager.ReadSnapshotsAsync(token)).Files)
        Assert.Equal(RewindCaptureManager.Hash(Encoding.UTF8.GetBytes("one")), record.Preimage.ContentHash)
        Assert.Equal(RewindCaptureManager.Hash(Encoding.UTF8.GetBytes("three")), record.Postimage!!.ContentHash)
        Assert.Equal([]string{record.Preimage.ContentHash!!}, backups.Names)
    }

    @Fact
    public async func RestoreUsesThePreimageOnlyWhileTheLatestPostimageMatches() Task {
        let files = MemoryFiles()
        files.Put("/work/kept", "kept-before")
        files.Put("/work/touched", "touched-before")
        let manager = RewindCaptureManager(MemoryBackups(), ManualTimeProvider())
        manager.BeginTurn("turn-1", "edit")
        for path in []string{"/work/kept", "/work/touched", "/work/created"} {
            let lease = (await manager.StageAsync(path, files, token))!!
            files.Put(path, "after")
            await lease.RecordVerifiedAsync(Encoding.UTF8.GetBytes("after"))
        }
        files.Put("/work/touched", "user")

        let outcomes = await manager.RestoreAsync("turn-1", token)

        Assert.Equal([]FileRestoreOutcome{
            FileRestoreOutcome("/work/kept", FileRestoreStatus.Restored),
            FileRestoreOutcome("/work/touched", FileRestoreStatus.UserModified),
            FileRestoreOutcome("/work/created", FileRestoreStatus.Restored)
        }, outcomes)
        Assert.Equal("kept-before", files.Text("/work/kept"))
        Assert.Equal("user", files.Text("/work/touched"))
        Assert.Null(files.Text("/work/created"))
    }

    @Theory
    @InlineData("failed")
    @InlineData("partial")
    @InlineData("replaced")
    @InlineData("moved")
    public async func UnverifiedSettlementRecordsSkippedNotAStalePostimage(kind string) Task {
        let files = MemoryFiles()
        files.Put("/work/a", "before")
        let manager = RewindCaptureManager(MemoryBackups(), ManualTimeProvider())
        manager.BeginTurn("turn-1", "first")
        let earlier = (await manager.StageAsync("/work/a", files, token))!!
        files.Put("/work/a", "verified")
        await earlier.RecordVerifiedAsync(Encoding.UTF8.GetBytes("verified"))
        let lease = (await manager.StageAsync("/work/a", files, token))!!
        let planned = Encoding.UTF8.GetBytes("planned")
        switch kind {
            case "failed" { lease.Skip("writeFailed") }
            case "partial" {
                files.Put("/work/a", "plan")
                await lease.RecordVerifiedAsync(planned)
            }
            case "replaced" {
                files.Put("/work/a", "someone else")
                await lease.RecordVerifiedAsync(planned)
            }
            default {
                files.Put("/work/a", planned)
                files.Alias("/work", "/elsewhere")
                await lease.RecordVerifiedAsync(planned)
            }
        }
        lease.Skip("ignored")

        let record = Assert.Single(Assert.Single(await manager.ReadSnapshotsAsync(token)).Files)
        Assert.Equal(FileStateKind.Skipped, record.Postimage!!.Kind)
        Assert.Equal(if kind == "failed" { "writeFailed" } else { "unverified" }, record.Postimage!!.Reason)
        let current = files.Text("/work/a")
        Assert.Equal(FileRestoreStatus.SkippedCapture, Assert.Single(await manager.RestoreAsync("turn-1", token)).Status)
        Assert.Equal(current, files.Text("/work/a"))
        Assert.Equal(0, manager.InFlight)
    }

    @Fact
    public async func CaptureFaultsSkipAndReleaseTheInFlightCountOnce() Task {
        let files = MemoryFiles()
        files.Put("/work/a", "before")
        let manager = RewindCaptureManager(MemoryBackups(fail: true), ManualTimeProvider())
        manager.BeginTurn("turn-1", "edit")
        let lease = (await manager.StageAsync("/work/a", files, token))!!
        Assert.Equal(1, manager.InFlight)
        files.FailStat = true
        await lease.RecordVerifiedAsync(Encoding.UTF8.GetBytes("after"))
        lease.ReleaseUnchanged()
        lease.Skip("again")
        await lease.RecordVerifiedAsync(Encoding.UTF8.GetBytes("after"))
        Assert.Equal(0, manager.InFlight)
        let record = Assert.Single(Assert.Single(await manager.ReadSnapshotsAsync(token)).Files)
        Assert.Equal(FileState.Skipped("unreadable"), record.Preimage)
        Assert.Equal(FileState.Skipped("unverified"), record.Postimage)
    }

    @Fact
    public async func HungCaptureReadsTimeOutOnTheInjectedClock() Task {
        let clock = ManualTimeProvider()
        let files = MemoryFiles()
        let reading = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        files.StatGate = () -> {
            reading.TrySetResult()
            return release.Task
        }
        let manager = RewindCaptureManager(MemoryBackups(), clock)
        manager.BeginTurn("turn-1", "edit")
        try {
            let staging = manager.StageAsync("/work/a", files, token)
            await reading.Task.WaitAsync(TestWatchdog.Timeout)
            clock.Advance(TimeSpan.FromSeconds(29))
            Assert.False(staging.IsCompleted)
            clock.Advance(TimeSpan.FromSeconds(1))
            let lease = (await staging.WaitAsync(TestWatchdog.Timeout))!!
            lease.Skip("writeFailed")
            let record = Assert.Single(Assert.Single(await manager.ReadSnapshotsAsync(token)).Files)
            Assert.Equal(FileState.Skipped("timeout"), record.Preimage)
        } finally { let _ = release.TrySetResult() }
    }

    @Fact
    public async func DisposeWaitsFiveSecondsThenFencesLateCaptures() Task {
        let clock = ManualTimeProvider()
        let files = MemoryFiles()
        let manager = RewindCaptureManager(MemoryBackups(), clock)
        manager.BeginTurn("turn-1", "edit")
        let lease = (await manager.StageAsync("/work/a", files, token))!!
        let disposing = manager.DisposeAsync()
        clock.Advance(TimeSpan.FromSeconds(4))
        Assert.False(disposing.IsCompleted)
        clock.Advance(TimeSpan.FromSeconds(1))
        await disposing.WaitAsync(TestWatchdog.Timeout)
        Assert.True(manager.IsFenced)
        files.Put("/work/a", "late")
        await lease.RecordVerifiedAsync(Encoding.UTF8.GetBytes("late"))
        Assert.Equal(0, manager.InFlight)
        let record = Assert.Single(Assert.Single(await manager.ReadSnapshotsAsync(token)).Files)
        Assert.Null(record.Postimage)
        Assert.Null(await manager.StageAsync("/work/b", files, token))
    }

    @OsFact(TestOs.Unix, "Checks Unix file modes and directory symlinks.")
    public async func StagedPreimagesKeepOriginalModeAndRejectASubstitutedSymlink() Task {
        using let directory = TestTempDirectory("rewind-backups")
        let root = await LocalWorkspaceFiles.Instance.RealPathAsync(directory.Path, token)
        let session = Path.Combine(root, "session")
        let privateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
        let _ = Directory.CreateDirectory(session, privateMode)
        let target = Path.Combine(root, "target")
        let originalMode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.GroupRead
        File.WriteAllText(target, "before")
        File.SetUnixFileMode(target, originalMode)
        using let store = RewindBackupStore(session)
        let manager = RewindCaptureManager(store, ManualTimeProvider())
        manager.BeginTurn("turn-1", "edit")
        let lease = (await manager.StageAsync(target, LocalWorkspaceFiles.Instance, token))!!
        File.WriteAllText(target, "after")
        await lease.RecordVerifiedAsync(Encoding.UTF8.GetBytes("after"))
        let record = Assert.Single(Assert.Single(await manager.ReadSnapshotsAsync(token)).Files)
        Assert.Equal(originalMode, record.Preimage.Mode)
        Assert.Null(record.Postimage!!.Mode)
        let hash = record.Preimage.BackupFile!!
        let backups = Path.Join(session, "rewind-file-snapshots", "backups")
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(Path.Join(backups, hash)))
        Assert.Equal(privateMode, File.GetUnixFileMode(backups))
        Assert.Equal("before", Encoding.UTF8.GetString(store.TryRead(hash, 100)!!))
        Assert.Null(store.TryRead(hash, 3))

        let elsewhere = directory.ChildPath("elsewhere")
        let _ = Directory.CreateDirectory(elsewhere)
        using let files = RewindBackupFiles(session, []string{"rewind-file-snapshots", "backups"})
        files.BeforeDirectoryOpenForTest = name -> {
            if name != "backups" { return }
            files.BeforeDirectoryOpenForTest = nil
            Directory.Move(backups, directory.ChildPath("moved"))
            let _ = Directory.CreateSymbolicLink(backups, elsewhere)
        }
        let _ = Assert.ThrowsAny[IOException](() -> files.Write("other", []uint8{1}))
        let _ = Assert.ThrowsAny[IOException](() -> files.TryRead(hash, 100))
        Assert.Empty(Directory.GetFileSystemEntries(elsewhere))
    }

    @OsFact(TestOs.Unix, "Checks capture through a Unix directory symlink.")
    public func BackupsAreCapturedThroughASymlinkedSessionAncestor() {
        using let directory = TestTempDirectory("rewind-ancestor-link")
        let session = directory.ChildPath(Path.Combine("real", "session"))
        let privateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
        let _ = Directory.CreateDirectory(session, privateMode)
        let alias = directory.ChildPath("alias")
        let _ = Directory.CreateSymbolicLink(alias, "real")
        using let store = RewindBackupStore(Path.Combine(alias, "session"))

        store.Write("image", []uint8{1})

        Assert.Equal([]uint8{1}, File.ReadAllBytes(Path.Combine(session, "rewind-file-snapshots", "backups", "image")))
        Assert.Equal([]uint8{1}, store.TryRead("image", 1))
    }

    @OsFact(TestOs.Unix, "Checks rejection of a symlink at the Unix session directory.")
    public func ASymlinkedSessionDirectoryRejectsBackupWrites() {
        using let directory = TestTempDirectory("rewind-session-link")
        let target = directory.ChildPath("target")
        let privateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
        let _ = Directory.CreateDirectory(target, privateMode)
        File.SetUnixFileMode(target, privateMode)
        let session = directory.ChildPath("session")
        let _ = Directory.CreateSymbolicLink(session, "target")
        using let files = RewindBackupFiles(session, []string{"backups"})

        let _ = Assert.ThrowsAny[IOException](() -> files.Write("image", []uint8{1}))
        Assert.Empty(Directory.GetFileSystemEntries(target))
    }

    @OsFact(TestOs.Unix, "Unix permits renaming a pinned directory.")
    public async func AReplacedAncestorCannotRedirectBackups() Task {
        using let directory = TestTempDirectory("rewind-ancestor")
        let root = await LocalWorkspaceFiles.Instance.RealPathAsync(directory.Path, token)
        let ancestor = Path.Combine(root, "owner")
        let moved = Path.Combine(root, "moved")
        let session = Path.Combine(ancestor, "session")
        let privateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
        let _ = Directory.CreateDirectory(session, privateMode)
        using let files = RewindBackupFiles(session, []string{"backups"})
        files.BeforeDirectoryOpenForTest = _ -> {
            files.BeforeDirectoryOpenForTest = nil
            Directory.Move(ancestor, moved)
            let _ = Directory.CreateDirectory(session, privateMode)
        }
        files.Write("image", []uint8{1})
        Assert.Equal([]uint8{1}, File.ReadAllBytes(Path.Combine(moved, "session", "backups", "image")))
        Assert.Empty(Directory.GetFileSystemEntries(session))
    }

    @OsFact(TestOs.Windows, "Needs Windows handle identities and private ACLs.")
    public func ChangedWindowsDirectoryIdentityStopsTheCapture() {
        if !OperatingSystem.IsWindows() { return }
        using let directory = TestTempDirectory("rewind-identity")
        let session = directory.ChildPath("session")
        let backups = Path.Combine(session, "backups")
        let moved = directory.ChildPath("moved")
        WindowsAtomicFile.EnsurePrivateLogDirectory(session)
        using let files = RewindBackupFiles(session, []string{"backups"})
        files.Write("original", []uint8{1})
        Assert.Equal([]uint8{1}, files.TryRead("original", 1))
        files.BeforeWindowsIdentityCheckForTest = name -> {
            if name != "backups" { return }
            Directory.Move(backups, moved)
            WindowsAtomicFile.EnsurePrivateLogDirectory(backups)
        }
        let failure = Assert.ThrowsAny[IOException](() -> files.Write("image", []uint8{2}))
        Assert.Contains("changed identity", failure.Message, StringComparison.Ordinal)
        Assert.Empty(Directory.GetFileSystemEntries(backups))
        Assert.Equal(Path.Combine(moved, "original"), Assert.Single(Directory.GetFileSystemEntries(moved)))
    }
}

// An in-memory execution seam whose writes commit on flush and whose writes can block.
internal sealed class MemoryFiles : IWorkspaceFiles, IWorkspaceNoFollowReads {
    private let contents Dictionary[string, []uint8] = Dictionary[string, []uint8](StringComparer.Ordinal)
    private let aliases Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    private let calls List[string] = List[string]()
    internal var FailStat bool
    // Reports no length, as a provider that cannot stat cheaply would, so capture must bound the read itself.
    internal var UnknownLength bool
    internal var StatGate Func[Task]? = nil
    internal var WriteGate Func[Task]? = nil
    internal var FailWrite bool

    internal prop Calls []string { get { lock contents { return calls.ToArray() } } }

    internal func Put(path string, text string) { Put(path, Encoding.UTF8.GetBytes(text)) }

    internal func Put(path string, bytes []uint8) { lock contents { contents[Canonical(path)] = bytes } }

    internal func Text(path string) string? {
        lock contents {
            return if contents.TryGetValue(Canonical(path), out let bytes) { Encoding.UTF8.GetString(bytes) } else { nil }
        }
    }

    internal func Length(path string) int64? {
        lock contents { return if contents.TryGetValue(Canonical(path), out let bytes) { int64(bytes.Length) } else { nil } }
    }

    // Maps one directory spelling to another physical directory, as a symlinked or moved parent would.
    internal func Alias(path string, physical string) { lock contents { aliases[path] = physical } }

    // Paths use the provider's POSIX spelling on every host, like a nonlocal target.
    internal func Canonical(path string) string {
        lock contents {
            let split = path.LastIndexOf('/')
            if split > 0 && aliases.TryGetValue(path.Substring(0, split), out let physical) {
                return physical + path.Substring(split)
            }
            return path
        }
    }

    private func Record(call string) { lock contents { calls.Add(call) } }

    public async func StatAsync(path string, token CancellationToken) ValueTask[WorkspaceStat?] {
        Record("stat:$path")
        if let gate = StatGate { await gate().ConfigureAwait(false) }
        if FailStat { throw IOException("stat failed") }
        lock contents {
            if !contents.TryGetValue(Canonical(path), out let bytes) { return nil }
            return WorkspaceStat(WorkspaceEntryKind.File, if UnknownLength { nil } else { int64(bytes.Length) },
                DateTimeOffset.UnixEpoch)
        }
    }

    public func OpenReadAsync(path string, token CancellationToken) ValueTask[Stream] {
        Record("read:$path")
        lock contents {
            if !contents.TryGetValue(Canonical(path), out let bytes) { throw FileNotFoundException(path) }
            return ValueTask.FromResult[Stream](MemoryStream(bytes, false))
        }
    }

    public func OpenRegularReadNoFollowAsync(path string, token CancellationToken) ValueTask[Stream?] {
        Record("read-no-follow:$path")
        lock contents {
            if !contents.TryGetValue(Canonical(path), out let bytes) { return ValueTask.FromResult[Stream?](nil) }
            return ValueTask.FromResult[Stream?](MemoryStream(bytes, false))
        }
    }

    public func OpenWriteAsync(path string, overwrite bool, token CancellationToken) ValueTask[Stream] {
        Record("write:$path")
        return ValueTask.FromResult[Stream](CommitStream(this, path))
    }

    internal async func CommitAsync(path string, bytes []uint8) Task {
        if let gate = WriteGate { await gate().ConfigureAwait(false) }
        if FailWrite {
            Put(path, bytes.AsSpan(0, bytes.Length / 2).ToArray())
            throw IOException("partial write")
        }
        Put(path, bytes)
    }

    public func ListAsync(path string, token CancellationToken) ValueTask[IReadOnlyList[string]] ->
        ValueTask.FromResult[IReadOnlyList[string]](Array.Empty[string]())

    public func RenameAsync(source string, destination string, overwrite bool, token CancellationToken) ValueTask ->
        throw NotSupportedException()

    public func DeleteAsync(path string, token CancellationToken) ValueTask {
        Record("delete:$path")
        lock contents { let _ = contents.Remove(Canonical(path)) }
        return ValueTask.CompletedTask
    }

    public func ReadLinkAsync(path string, token CancellationToken) ValueTask[string?] -> ValueTask.FromResult[string?](nil)

    public func RealPathAsync(path string, token CancellationToken) ValueTask[string] {
        lock contents {
            return ValueTask.FromResult(if aliases.TryGetValue(path, out let physical) { physical } else { Canonical(path) })
        }
    }

    public func ProbeChangeAsync(path string, token CancellationToken) ValueTask[string?] -> ValueTask.FromResult[string?](nil)
}

internal sealed class CommitStream(files MemoryFiles, path string) : MemoryStream {
    public override func FlushAsync(token CancellationToken) Task -> files.CommitAsync(path, ToArray())
}

internal sealed class MemoryBackups(fail bool = false) : IRewindBackupStore {
    private let blobs Dictionary[string, []uint8] = Dictionary[string, []uint8](StringComparer.Ordinal)

    internal prop Names []string { get { lock blobs { return blobs.Keys.Order().ToArray() } } }

    public func Write(contentHash string, bytes []uint8) {
        if fail { throw IOException("backup failed") }
        lock blobs { blobs[contentHash] = bytes }
    }

    public func TryRead(contentHash string, maxBytes int32) ([]uint8)? {
        lock blobs { return if blobs.TryGetValue(contentHash, out let bytes) { bytes } else { nil } }
    }
}
