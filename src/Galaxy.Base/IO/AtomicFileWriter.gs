package Galaxy.Base.IO

import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.IO
import System.Runtime.InteropServices
import System.Runtime.Versioning
import System.Text
import System.Threading

public shared class AtomicFileWriter {
    internal const WindowsRetryCount int32 = 3

    public func Write(path string, contents ReadOnlyMemory[uint8], durable bool = false) {
        WriteCore(path, durable, stream -> stream.Write(contents.Span),
            (stream, toDisk) -> stream.Flush(toDisk), WaitForWindowsRetry)
    }

    internal func WriteObserved(path string, expectedTarget string, baseline AtomicFileBaseline?,
                                contents ReadOnlyMemory[uint8]) (int64, int64, int64) {
        let expectation = AtomicFileExpectation(expectedTarget, baseline)
        WriteCore(path, false, stream -> stream.Write(contents.Span),
            (stream, toDisk) -> stream.Flush(toDisk), WaitForWindowsRetry,
            expectation: expectation)
        return expectation.StagedIdentity
    }

    internal func WriteCore(path string, durable bool, write Action[FileStream],
                            flush Action[FileStream, bool], delay Action[TimeSpan],
                            setUnixGroup Action[SafeFileHandle, uint32]? = nil,
                            syncUnixDirectory Action[SafeFileHandle]? = nil,
                            setUnixMode Action[SafeFileHandle, UnixFileMode]? = nil,
                            statUnixStage Func[SafeFileHandle, UnixFileStatus]? = nil,
                            inspectWindowsStage Action[SafeFileHandle]? = nil,
                            expectation AtomicFileExpectation? = nil,
                            applyWindowsDacl Action[SafeFileHandle]? = nil) {
        ArgumentException.ThrowIfNullOrEmpty(path)
        if path.Contains('\0') { throw ArgumentException("File paths cannot contain NUL.", "path") }
        let temporary = ".galaxy-${Guid.NewGuid():N}"
        if OperatingSystem.IsWindows() {
            WindowsAtomicFile.Write(path, temporary, durable, write, flush, delay, inspectWindowsStage, expectation, applyWindowsDacl)
        } else if OperatingSystem.IsLinux() || OperatingSystem.IsMacOS() {
            let absolute = if Path.IsPathRooted(path) { path } else { Path.Combine(Directory.GetCurrentDirectory(), path) }
            UnixAtomicFile.Write(absolute, path, temporary, durable, write, flush, setUnixGroup, syncUnixDirectory, setUnixMode, statUnixStage, expectation)
        } else {
            throw PlatformNotSupportedException("The platform does not provide the required atomic file operations.")
        }
    }

    @SupportedOSPlatform("windows")
    internal func ResolveWindowsTarget(path string) (string, bool) {
        let destination = FileInfo(Path.GetFullPath(path))
        let linkTarget = destination.LinkTarget
        if linkTarget == nil {
            try {
                RequireFile(destination.FullName)
                return (destination.FullName, true)
            } catch (e FileNotFoundException) {
                let failing = FindFailingLinkTarget(destination.FullName, true)
                if failing != nil { throw MissingLinkTarget(path, failing, e) }
                return (destination.FullName, false)
            } catch (e DirectoryNotFoundException) {
                let failing = FindFailingLinkTarget(destination.FullName, true)
                if failing != nil { throw MissingLinkTarget(path, failing, e) }
                return (destination.FullName, false)
            }
        }
        try {
            return (WindowsAtomicFile.ResolveLinkReferent(destination.FullName), true)
        } catch (e FileNotFoundException) {
            throw MissingLinkTarget(path, FindFailingLinkTarget(destination.FullName, true) ?? linkTarget, e)
        } catch (e DirectoryNotFoundException) {
            throw MissingLinkTarget(path, FindFailingLinkTarget(destination.FullName, true) ?? linkTarget, e)
        }
    }

    internal func ResolveUnixTarget(path string, callerPath string? = nil) (string, bool) {
        // Resolve in filesystem order, before a managed path can fold symlink/.. components.
        let (resolved, error) = RealPath(path)
        if resolved != nil {
            RequireFile(resolved)
            return (resolved, true)
        }
        if error != 2 {
            if error == 20 { // ENOTDIR can also mean a link's stored path cannot resolve.
                let failing = FindFailingLinkTarget(path, false)
                if failing != nil { throw MissingLinkTarget(callerPath ?? path, failing, RealPathError(path, error)) }
            }
            throw RealPathError(path, error)
        }
        let parentPath = Path.GetDirectoryName(path)
        let parent = if string.IsNullOrEmpty(parentPath) { "." } else { parentPath }
        let (resolvedParent, parentError) = RealPath(parent)
        if resolvedParent == nil {
            let failing = FindFailingLinkTarget(path, false)
            if failing != nil { throw MissingLinkTarget(callerPath ?? path, failing, RealPathError(path, error)) }
            throw RealPathError(parent, parentError)
        }
        let name = Path.GetFileName(path)
        if name == "" { throw IOException("Atomic write requires a file destination: '$path'.") }
        let destination = Path.Combine(resolvedParent, name)
        let link = FileInfo(destination)
        let linkTarget = link.LinkTarget
        if linkTarget != nil {
            throw MissingLinkTarget(callerPath ?? path, FindFailingLinkTarget(path, false) ?? linkTarget, RealPathError(path, error))
        }
        return (destination, false)
    }

    private func FindFailingLinkTarget(path string, windows bool) string? {
        // Diagnostic traversal only. Each component keeps its originating readlink text;
        // a missing suffix outside that text is not a dangling symlink.
        let pending = Stack[(string, string?)]()
        var current = Path.GetPathRoot(path)!!
        PushComponents(pending, path.Substring(current.Length), nil, windows)
        var hops = 0
        while pending.Count != 0 {
            let (part, literal) = pending.Pop()
            if part == "." { continue }
            if part == ".." {
                current = Path.GetDirectoryName(current) ?? current
                continue
            }
            let candidate = Path.Combine(current, part)
            try {
                let target = FileInfo(candidate).LinkTarget ??
                    (if windows { DirectoryInfo(candidate).LinkTarget } else { nil })
                if target != nil {
                    hops++
                    if hops > 63 { return nil }
                    let root = Path.GetPathRoot(target)
                    if !string.IsNullOrEmpty(root) {
                        if !Path.IsPathFullyQualified(target) { return target }
                        current = root
                        PushComponents(pending, target.Substring(root.Length), target, windows)
                    } else {
                        PushComponents(pending, target, target, windows)
                    }
                } else {
                    let attributes = File.GetAttributes(candidate)
                    if pending.Count != 0 && (attributes & FileAttributes.Directory) == FileAttributes.None {
                        let (_, nextLiteral) = pending.Peek()
                        return nextLiteral
                    }
                    current = candidate
                }
            } catch (FileNotFoundException) {
                return literal
            } catch (DirectoryNotFoundException) {
                return literal
            }
        }
        return nil
    }

    private func PushComponents(pending Stack[(string, string?)], path string, literal string?, windows bool) {
        let separators = if windows { []char{'\\', '/'} } else { []char{'/'} }
        let parts = path.Split(separators, StringSplitOptions.RemoveEmptyEntries)
        var i = parts.Length
        while i > 0 {
            i--
            pending.Push((parts[i], literal))
        }
    }

    private func RequireFile(path string) {
        if (File.GetAttributes(path) & FileAttributes.Directory) != FileAttributes.None {
            throw IOException("Atomic write requires a file destination: '$path'.")
        }
    }

    private func MissingLinkTarget(destination string, target string, cause Exception) FileNotFoundException ->
        FileNotFoundException("Cannot atomically write through symbolic link '$destination': target '$target' does not exist.",
            destination, cause)

    internal func DestinationChanged(path string) IOException ->
        IOException("Atomic write destination or its metadata changed before commit: '$path'.")

    internal func ResolveUnixReadTarget(path string) string? {
        let (resolved, error) = RealPath(path)
        if resolved == nil && error != 2 && error != 20 { throw RealPathError(path, error) }
        return resolved
    }

    private func RealPathError(path string, error int32) IOException ->
        IOException("Cannot resolve '$path' (realpath errno $error).")

    private func RealPath(path string) (string?, int32) {
        let input = Marshal.StringToCoTaskMemUTF8(path)
        try {
            let result = if OperatingSystem.IsMacOS() { DarwinRealPath(input, IntPtr.Zero) } else { LinuxRealPath(input, IntPtr.Zero) }
            if result == IntPtr.Zero { return (nil, Marshal.GetLastPInvokeError()) }
            try {
                var length = 0
                while Marshal.ReadByte(result, length) != 0 { length++ }
                let bytes = [length]uint8
                Marshal.Copy(result, bytes, 0, length)
                // A native name that is not valid UTF-8 cannot be passed back to managed file APIs losslessly.
                return (UTF8Encoding(false, true).GetString(bytes), 0)
            } finally {
                if OperatingSystem.IsMacOS() { DarwinFree(result) } else { LinuxFree(result) }
            }
        } finally {
            Marshal.FreeCoTaskMem(input)
        }
    }

    @DllImport("libc", EntryPoint: "realpath", SetLastError: true)
    private func LinuxRealPath(path nint, resolved nint) nint;

    @DllImport("libc", EntryPoint: "free")
    private func LinuxFree(pointer nint);

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "realpath", SetLastError: true)
    private func DarwinRealPath(path nint, resolved nint) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "free")
    private func DarwinFree(pointer nint);

    internal func ReplaceWithRetry(windows bool, replace Action, delay Action[TimeSpan]) {
        var retries = 0
        while true {
            try {
                replace()
                return
            } catch (e Exception) {
                if !windows || retries == WindowsRetryCount ||
                    (e.HResult != -2147024891 && !IsWindowsSharingError(e.HResult)) { rethrow }
            }
            retries++
            delay(WindowsRetryDelay(retries))
        }
    }

    private func WaitForWindowsRetry(duration TimeSpan) {
        Thread.Sleep(duration)
    }

    internal func WindowsRetryDelay(attempt int32) TimeSpan -> TimeSpan.FromMilliseconds(50 * attempt)

    internal func IsWindowsSharingError(hresult int32) bool ->
        hresult == -2147024864 || hresult == -2147024863 // Sharing violation (32) and lock violation (33).
}
