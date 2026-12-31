package Galaxy.Base.IO

import System
import System.IO
import System.Threading
import System.Threading.Tasks

internal sealed class AtomicFileBaseline(bytes ReadOnlyMemory[uint8], identity (int64, int64, int64)) {
    internal let Bytes ReadOnlyMemory[uint8] = bytes
    internal let Identity (int64, int64, int64) = identity
}

internal sealed class FileReadLimitException : IOException {}

internal sealed class AtomicFileExpectation(target string, baseline AtomicFileBaseline?) {
    internal let Baseline AtomicFileBaseline? = baseline
    internal var StagedIdentity (int64, int64, int64) = (0L, 0L, 0L)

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

    internal func Capture(path string, maxBytes int32? = nil) AtomicFileBaseline? {
        if !OperatingSystem.IsWindows() { return UnixAtomicFile.CaptureBaseline(path, maxBytes) }
        let stream = Open(path)
        if stream == nil { return nil }
        using let input = stream
        let identity = WindowsAtomicFile.Identity(input.SafeFileHandle, path)
        return AtomicFileBaseline(ReadBytes(input, maxBytes), identity)
    }

    internal func ReadBytes(input FileStream, maxBytes int32? = nil) ReadOnlyMemory[uint8] {
        if let limit = maxBytes {
            let length = input.Length
            if length > limit { throw FileReadLimitException() }
            let data = GC.AllocateUninitializedArray[uint8](int32(length))
            input.ReadExactly(data)
            if input.ReadByte() != -1 {
                if length == limit { throw FileReadLimitException() }
                throw IOException("file grew while reading")
            }
            return ReadOnlyMemory[uint8](data)
        }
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
}
