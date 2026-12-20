package Galaxy.Base.IO

import Microsoft.Win32.SafeHandles
import System
import System.IO
import System.Threading
import System.Threading.Tasks

internal sealed class AtomicFileBaseline(bytes ReadOnlyMemory[uint8], identity (int64, int64, int64)) {
    internal let Bytes ReadOnlyMemory[uint8] = bytes
    internal let Identity (int64, int64, int64) = identity
}

internal sealed class AtomicFileExpectation(target string, baseline AtomicFileBaseline?) {
    internal let Baseline AtomicFileBaseline? = baseline

    internal func CheckTarget(actual string) {
        if !AdvisoryFileLock.PathComparer.Equals(target, actual) {
            throw AtomicFileWriter.DestinationChanged(actual)
        }
    }

    internal func CheckBaseline(actual string) {
        let expected = Baseline
        let current = AtomicFileRead.Capture(actual)
        if expected == nil || current == nil {
            if expected != current { throw AtomicFileWriter.DestinationChanged(actual) }
        } else if expected.Identity != current.Identity || !expected.Bytes.Span.SequenceEqual(current.Bytes.Span) {
            throw AtomicFileWriter.DestinationChanged(actual)
        }
    }
}

internal shared class AtomicFileRead {
    internal async func CaptureAsync(path string, clock TimeProvider, token CancellationToken) Task[AtomicFileBaseline?] {
        var retries = 0
        while true {
            token.ThrowIfCancellationRequested()
            try {
                return Capture(path)
            } catch (e IOException) {
                if !OperatingSystem.IsWindows() || retries == AtomicFileWriter.WindowsRetryCount ||
                    !AtomicFileWriter.IsWindowsSharingError(e.HResult) { rethrow }
            }
            retries++
            await Task.Delay(AtomicFileWriter.WindowsRetryDelay(retries), clock, token).ConfigureAwait(false)
        }
    }

    internal func Capture(path string) AtomicFileBaseline? {
        let stream = Open(path)
        if stream == nil { return nil }
        using let input = stream
        let identity = Identify(input.SafeFileHandle, path)
        return AtomicFileBaseline(ReadBytes(input), identity)
    }

    internal func ReadBytes(input FileStream) ReadOnlyMemory[uint8] {
        using let bytes = MemoryStream()
        input.CopyTo(bytes)
        return ReadOnlyMemory[uint8](bytes.ToArray())
    }

    private func Open(path string) FileStream? {
        try {
            return FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)
        } catch (FileNotFoundException) {
            return nil
        }
    }

    private func Identify(handle SafeFileHandle, path string) (int64, int64, int64) {
        if OperatingSystem.IsWindows() { return WindowsAtomicFile.Identity(handle, path) }
        let status = UnixFilePermissions.Read(handle)
        if (status.Mode & 0xF000) != 0x8000 || status.Inode == 0 {
            throw IOException("Cannot identify a regular file at '$path'.")
        }
        return (status.Device, status.Inode, 0)
    }
}
