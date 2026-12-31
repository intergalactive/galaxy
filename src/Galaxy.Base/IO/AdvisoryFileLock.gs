package Galaxy.Base.IO

import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.IO
import System.Runtime.InteropServices
import System.Runtime.Versioning
import System.Threading
import System.Threading.Tasks

public enum CrossProcessLockCause { Contended, Unsupported }

public sealed class CrossProcessLockException(path string, cause CrossProcessLockCause, inner Exception? = nil)
    : IOException("CrossProcessLock ($cause): '$path'.", inner) {
    public let LockPath string = path
    public let Cause CrossProcessLockCause = cause
}

public sealed class AdvisoryFileLease : IDisposable {
    private var release Action?
    private let handle SafeFileHandle?
    private let missing bool
    public let TargetPath string

    internal init(path string, handle SafeFileHandle?, missing bool, release Action) {
        TargetPath = path
        this.handle = handle
        this.missing = missing
        this.release = release
    }

    internal func ReadRevision() Guid? {
        if handle == nil { return if missing { Guid.Empty } else { nil } }
        try {
            let length = RandomAccess.GetLength(handle)
            if length == 0L { return Guid.Empty }
            let bytes = GC.AllocateUninitializedArray[uint8](16)
            if length == bytes.Length && RandomAccess.Read(handle, bytes, 0L) == bytes.Length {
                let revision = Guid(bytes)
                if revision != Guid.Empty { return revision }
            }
        } catch (IOException) {
            // A read can still display values without a usable mutation receipt.
        }
        return nil
    }

    internal func AdvanceRevision() Guid {
        let revision = Guid.NewGuid()
        let file = handle!!
        let bytes = revision.ToByteArray()
        RandomAccess.Write(file, bytes, 0L)
        if RandomAccess.GetLength(file) != bytes.Length { RandomAccess.SetLength(file, bytes.Length) }
        RandomAccess.FlushToDisk(file)
        return revision
    }

    public func Dispose() {
        Interlocked.Exchange(ref release, nil)?.Invoke()
    }
}

public shared class AdvisoryFileLock {
    internal let PathComparer StringComparer =
        if OperatingSystem.IsWindows() { StringComparer.OrdinalIgnoreCase } else { StringComparer.Ordinal }
    private let gate object = Object()
    private let entries Dictionary[string, Entry] = Dictionary[string, Entry](PathComparer)
    private let timeout TimeSpan = TimeSpan.FromSeconds(5)
    private let retry TimeSpan = TimeSpan.FromMilliseconds(50)
    private const LockUnlock int32 = 8

    private sealed class Entry {
        internal var References int32 = 0
        internal var Held bool = false
        internal var Released TaskCompletionSource? = nil
    }

    internal func Resolve(path string) string {
        ArgumentException.ThrowIfNullOrEmpty(path)
        if path.Contains('\0') { throw ArgumentException("File paths cannot contain NUL.", "path") }
        if OperatingSystem.IsWindows() { return WindowsAtomicFile.CanonicalLockTarget(path) }
        if OperatingSystem.IsLinux() || OperatingSystem.IsMacOS() {
            let (target, exists) = AtomicFileWriter.ResolveUnixTarget(path)
            if exists && (UnixFilePermissions.Read(target).Mode & 0xF000) != 0x8000 {
                throw IOException("The persistence target is not a regular file: '$target'.")
            }
            return target
        }
        throw PlatformNotSupportedException()
    }

    public func AcquireAsync(path string, clock TimeProvider, cancellationToken CancellationToken,
                             crossProcess bool = true) Task[AdvisoryFileLease] ->
        AcquireCoreAsync(path, clock, cancellationToken, crossProcess, false)

    internal func AcquireObservationAsync(path string, clock TimeProvider,
                                          cancellationToken CancellationToken) Task[AdvisoryFileLease] ->
        AcquireCoreAsync(path, clock, cancellationToken, false, true)

    private async func AcquireCoreAsync(path string, clock TimeProvider, cancellationToken CancellationToken,
                                        crossProcess bool, observe bool) Task[AdvisoryFileLease] {
        cancellationToken.ThrowIfCancellationRequested()
        let target = ResolveForAcquisition(path, crossProcess)
        let entry = Retain(target)
        var entered = false
        var handle SafeFileHandle? = nil
        var missing = false
        try {
            await EnterAsync(target, entry, clock, cancellationToken).ConfigureAwait(false)
            entered = true
            cancellationToken.ThrowIfCancellationRequested()
            if crossProcess {
                handle = await AcquireCrossProcessAsync(target + ".lock", clock, cancellationToken).ConfigureAwait(false)
            } else if observe {
                // Reads must neither create the sidecar nor wait for a foreign writer.
                let sidecar = target + ".lock"
                try {
                    handle = if OperatingSystem.IsWindows() { WindowsAtomicFile.TryOpenLease(sidecar, true) }
                        else { TryOpenUnixLease(sidecar, existingOnly: true) }
                } catch (FileNotFoundException) {
                    missing = true
                } catch (e Exception) when (IsUnusable(e)) {
                    // This snapshot cannot authorize a guarded write.
                }
            }
            cancellationToken.ThrowIfCancellationRequested()
            if !PathComparer.Equals(target, Resolve(path)) { throw AtomicFileWriter.DestinationChanged(path) }
            return OwnLease(target, entry, handle, missing)
        } catch (Exception) {
            Release(target, entry, entered, handle)
            rethrow
        }
    }

    private func OwnLease(target string, entry Entry, handle SafeFileHandle?, missing bool) AdvisoryFileLease ->
        AdvisoryFileLease(target, handle, missing, () -> Release(target, entry, true, handle))

    private func ResolveForAcquisition(path string, crossProcess bool) string {
        try {
            return Resolve(path)
        } catch (e Exception) when (crossProcess && IsUnusable(e) && !(e is FileNotFoundException)) {
            throw CrossProcessLockException(path + ".lock", CrossProcessLockCause.Unsupported, e)
        }
    }

    private async func EnterAsync(target string, entry Entry, clock TimeProvider, cancellationToken CancellationToken) Task {
        let start = clock.GetTimestamp()
        var remaining = timeout
        while remaining > TimeSpan.Zero {
            cancellationToken.ThrowIfCancellationRequested()
            let released = TryEnter(entry)
            if released == nil { return }
            await released.Task.WaitAsync(remaining, clock, cancellationToken).ConfigureAwait(false)
            remaining = timeout - clock.GetElapsedTime(start)
        }
        throw TimeoutException("Timed out waiting for the in-process file lock for '$target'.")
    }

    private func TryEnter(entry Entry) TaskCompletionSource? {
        lock gate {
            if !entry.Held {
                entry.Held = true
                return nil
            }
            entry.Released ??= TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            return entry.Released
        }
    }

    private func Retain(path string) Entry {
        lock gate {
            if entries.TryGetValue(path, out let existing) {
                existing.References += 1
                return existing
            }
            let entry = Entry()
            entry.References = 1
            entries.Add(path, entry)
            return entry
        }
    }

    private func Release(path string, entry Entry, entered bool, handle SafeFileHandle?) {
        try {
            if handle != nil {
                try {
                    // A concurrent spawn may retain the file description past this close.
                    if OperatingSystem.IsMacOS() { let _ = DarwinFlock(handle, LockUnlock) }
                    else if OperatingSystem.IsLinux() { let _ = LinuxFlock(handle, LockUnlock) }
                } finally {
                    handle.Dispose()
                }
            }
        } finally {
            var released TaskCompletionSource? = nil
            lock gate {
                if entered {
                    entry.Held = false
                    released = entry.Released
                    entry.Released = nil
                }
                entry.References -= 1
                if entry.References == 0 { let _ = entries.Remove(path) }
            }
            let _ = released?.TrySetResult()
        }
    }

    private async func AcquireCrossProcessAsync(path string, clock TimeProvider,
                                                cancellationToken CancellationToken) Task[SafeFileHandle] {
        let start = clock.GetTimestamp()
        while true {
            cancellationToken.ThrowIfCancellationRequested()
            let handle = TryAcquire(path)
            if handle != nil { return handle }
            let remaining = timeout - clock.GetElapsedTime(start)
            if remaining <= TimeSpan.Zero { break }
            await Task.Delay(if remaining < retry { remaining } else { retry }, clock, cancellationToken).ConfigureAwait(false)
            cancellationToken.ThrowIfCancellationRequested()
            if clock.GetElapsedTime(start) >= timeout { break }
        }
        throw CrossProcessLockException(path, CrossProcessLockCause.Contended)
    }

    private func IsUnusable(e Exception) bool ->
        e is IOException || e is UnauthorizedAccessException || e is NotSupportedException

    private func TryAcquire(path string) SafeFileHandle? {
        try {
            if OperatingSystem.IsWindows() { return WindowsAtomicFile.TryOpenLease(path) }
            return TryOpenUnixLease(path)
        } catch (e Exception) when (IsUnusable(e)) {
            throw CrossProcessLockException(path, CrossProcessLockCause.Unsupported, e)
        }
    }

    internal func TryOpenUnixLease(path string, beforeDarwinPublish Action? = nil,
                                  existingOnly bool = false) SafeFileHandle? {
        let parent = Path.GetDirectoryName(path)!!
        let name = Path.GetFileName(path)
        using let directory = UnixFilePermissions.OpenDirectory(parent)
        let directoryStatus = UnixFilePermissions.Read(directory)
        let user = UnixFilePermissions.EffectiveUser()
        // A replaceable sidecar could split one lease into two different inodes.
        if (directoryStatus.User != user && directoryStatus.User != 0) ||
            (((directoryStatus.Mode & 0x18) == 0x18 || (directoryStatus.Mode & 3) == 3) &&
                (directoryStatus.Mode & 0x200) == 0) {
            throw IOException("The lock directory does not protect its entries: '$parent'.")
        }
        UnixFilePermissions.RequirePrivateParent(directory, parent)
        let existing = UnixFilePermissions.ReadAt(directory, name)
        if existing == nil && existingOnly { throw FileNotFoundException(nil, path) }
        if existing != nil { CheckLeaseFile(path, existing.Value, user) }
        let darwin = OperatingSystem.IsMacOS()
        if existing == nil && OperatingSystem.IsMacOS() {
            PublishDarwinLease(directory, name, path, user, beforeDarwinPublish)
            let winner = UnixFilePermissions.ReadAt(directory, name)
            if winner == nil { throw IOException("The published lock entry is missing: '$path'.") }
            CheckLeaseFile(path, winner.Value, user)
        }
        let input = Marshal.StringToCoTaskMemUTF8(name)
        try {
            // PAL flags: O_RDWR | O_NOFOLLOW | O_CLOEXEC, plus O_CREAT | O_EXCL for creation.
            let flags = 2 | UnixFilePermissions.OpenNoFollow | UnixFilePermissions.OpenCloseOnExec
            var fd = IntPtr(-1)
            var created = false
            if existing == nil && !darwin {
                fd = OpenAt(directory, input, flags | 0x60, 0x180)
                created = fd != IntPtr(-1)
                if !created && Marshal.GetLastPInvokeError() != 17 {
                    throw IOException("Cannot create '$path' (errno ${Marshal.GetLastPInvokeError()}).")
                }
            }
            if !created { fd = OpenAt(directory, input, flags, 0) }
            if fd == IntPtr(-1) { throw IOException("Cannot open '$path' (errno ${Marshal.GetLastPInvokeError()}).") }
            let handle = SafeFileHandle(fd, true)
            var acquired = false
            try {
                if created && OperatingSystem.IsLinux() {
                    File.SetUnixFileMode(handle, UnixFileMode(0x180))
                }
                CheckLeaseFile(path, UnixFilePermissions.Read(handle), user)
                if darwin && UnixFilePermissions.ReadAcl(handle).Length != 0 {
                    throw IOException("Cannot lock '$path': an extended ACL is present.")
                }
                let locked = if darwin { DarwinFlock(handle, 6) } else { LinuxFlock(handle, 6) } // LOCK_EX | LOCK_NB
                if locked == 0 {
                    acquired = true
                    return handle
                }
                let error = Marshal.GetLastPInvokeError()
                if error == (if darwin { 35 } else { 11 }) { return nil }
                throw IOException("Cannot lock '$path' (errno $error).")
            } finally {
                if !acquired { handle.Dispose() }
            }
        } finally {
            Marshal.FreeCoTaskMem(input)
        }
    }

    @SupportedOSPlatform("macos")
    private func PublishDarwinLease(directory SafeFileHandle, name string, path string, user uint32,
                                    beforePublish Action?) {
        let temporary = ".galaxy-lock-${Guid.NewGuid():N}"
        using let handle = UnixAtomicFile.OpenRelative(directory, temporary, 2 | 0x60, 0x180)
        var published = false
        try {
            UnixFilePermissions.PrepareStageAcl(handle, path)
            File.SetUnixFileMode(handle, UnixFileMode(0x180))
            CheckLeaseFile(path, UnixFilePermissions.Read(handle), user)
            beforePublish?.Invoke()
            published = UnixAtomicFile.TryPublishDarwinNewEntry(directory, temporary, name)
        } finally {
            if !published { UnixAtomicFile.Remove(directory, temporary) }
        }
    }

    private func CheckLeaseFile(path string, status UnixFileStatus, user uint32) {
        if (status.Mode & 0xF000) != 0x8000 || status.User != user || (status.Mode & 0x1FF) != 0x180 {
            throw IOException("The lock entry is not a private regular file: '$path'.")
        }
    }

    @DllImport("System.Native", EntryPoint: "SystemNative_OpenAt", SetLastError: true)
    private func OpenAt(dir SafeFileHandle, path nint, flags int32, mode int32) nint;
    @DllImport("libc", EntryPoint: "flock", SetLastError: true)
    private func LinuxFlock(file SafeFileHandle, operation int32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "flock", SetLastError: true)
    private func DarwinFlock(file SafeFileHandle, operation int32) int32;
}
