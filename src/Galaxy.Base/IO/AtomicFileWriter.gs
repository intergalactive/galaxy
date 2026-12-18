package Galaxy.Base.IO

import Microsoft.Win32.SafeHandles
import System
import System.IO
import System.Runtime.InteropServices
import System.Text
import System.Threading

public shared class AtomicFileWriter {
    public func Write(path string, contents ReadOnlyMemory[uint8], durable bool = false) {
        WriteCore(path, durable, stream -> stream.Write(contents.Span),
            (stream, toDisk) -> stream.Flush(toDisk), WaitForWindowsRetry)
    }

    internal func WriteCore(path string, durable bool, write Action[FileStream],
                            flush Action[FileStream, bool], delay Action[TimeSpan],
                            setUnixGroup Action[SafeFileHandle, uint32]? = nil) {
        ArgumentException.ThrowIfNullOrEmpty(path)
        if path.Contains('\0') { throw ArgumentException("File paths cannot contain NUL.", "path") }
        let (target, exists) = if OperatingSystem.IsWindows() { ResolveWindowsTarget(path) } else { ResolveUnixTarget(path) }
        let temporary = Path.Combine(Path.GetDirectoryName(target)!!, ".galaxy-${Guid.NewGuid():N}")
        if OperatingSystem.IsWindows() {
            WindowsAtomicFile.Write(target, exists, temporary, durable, write, flush, delay)
        } else {
            WriteUnix(target, exists, temporary, durable, write, flush, setUnixGroup)
        }
    }

    @System.Runtime.Versioning.UnsupportedOSPlatform("windows")
    private func WriteUnix(target string, exists bool, temporary string, durable bool,
                           write Action[FileStream], flush Action[FileStream, bool],
                           setUnixGroup Action[SafeFileHandle, uint32]?) {
        let privateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite
        let hasPermissions = UnixFilePermissions.SupportsPermissions(Path.GetDirectoryName(target)!!)
        let options = FileStreamOptions{Mode: FileMode.CreateNew, Access: FileAccess.Write, Share: FileShare.None}
        if hasPermissions { options.UnixCreateMode = privateMode }
        let metadata UnixFileStatus? = if exists && hasPermissions { UnixFilePermissions.Read(target) } else { nil }
        let user = if hasPermissions { UnixFilePermissions.EffectiveUser() } else { uint32(0) }
        if metadata != nil && metadata.Value.User != user {
            throw IOException("Cannot atomically replace '$target': its owner differs from the effective user.")
        }
        let mode = if metadata != nil { metadata.Value.PermissionBits } else { privateMode }
        var ownsTemporary = false
        try {
            {
                using let stream = FileStream(temporary, options)
                ownsTemporary = true
                let handle = stream.SafeFileHandle
                if hasPermissions {
                    if metadata != nil {
                        if setUnixGroup != nil { setUnixGroup(handle, metadata.Value.Group) }
                        else { UnixFilePermissions.SetGroup(handle, metadata.Value.Group) }
                    }
                    UnixFilePermissions.RemoveInheritedAcl(handle)
                    File.SetUnixFileMode(handle, mode)
                    VerifyUnixPermissions(handle, temporary, user, mode, metadata)
                }
                write(stream)
                flush(stream, durable)
                if hasPermissions { VerifyUnixPermissions(handle, temporary, user, mode, metadata) }
            }
            File.Move(temporary, target, true)
        } catch (failure Exception) {
            if ownsTemporary {
                try {
                    File.Delete(temporary)
                } catch (cleanup Exception) {
                    throw AggregateException("Atomic write and temporary file cleanup both failed.", failure, cleanup)
                }
            }
            rethrow
        }
    }

    private func VerifyUnixPermissions(handle SafeFileHandle, path string, user uint32, mode UnixFileMode,
                                       metadata UnixFileStatus?) {
        let staged = UnixFilePermissions.Read(handle)
        if staged.User != user || (staged.Mode & 0xFFF) != int32(mode) ||
            (metadata != nil && staged.Group != metadata.Value.Group) {
            throw IOException("Staged file '$path' does not have the intended owner, group, or mode.")
        }
    }

    private func ResolveWindowsTarget(path string) (string, bool) {
        let destination = FileInfo(Path.GetFullPath(path))
        let linkTarget = destination.LinkTarget
        if linkTarget == nil {
            try {
                RequireFile(destination.FullName)
                return (destination.FullName, true)
            } catch (FileNotFoundException) {
                return (destination.FullName, false)
            } catch (DirectoryNotFoundException) {
                return (destination.FullName, false)
            }
        }
        var referent = linkTarget
        try {
            let resolved = destination.ResolveLinkTarget(true)
            if resolved == nil {
                throw IOException("Could not resolve symbolic link '${destination.FullName}'.")
            }
            referent = resolved.FullName
            RequireFile(referent)
            return (referent, true)
        } catch (e FileNotFoundException) {
            throw MissingLinkTarget(path, referent, e)
        } catch (e DirectoryNotFoundException) {
            throw MissingLinkTarget(path, referent, e)
        }
    }

    private func ResolveUnixTarget(path string) (string, bool) {
        // Resolve in filesystem order, before a managed path can fold symlink/.. components.
        let (resolved, error) = RealPath(path)
        if resolved != nil {
            RequireFile(resolved)
            return (resolved, true)
        }
        if error != 2 { throw RealPathError(path, error) }

        let parentPath = Path.GetDirectoryName(path)
        let parent = if string.IsNullOrEmpty(parentPath) { "." } else { parentPath }
        let (resolvedParent, parentError) = RealPath(parent)
        if resolvedParent == nil { throw RealPathError(parent, parentError) }
        let name = Path.GetFileName(path)
        if name == "" { throw IOException("Atomic write requires a file destination: '$path'.") }
        let destination = Path.Combine(resolvedParent, name)
        let link = FileInfo(destination)
        let linkTarget = link.LinkTarget
        if linkTarget != nil {
            let missing = link.ResolveLinkTarget(true)?.FullName ?? linkTarget
            throw MissingLinkTarget(path, missing, RealPathError(path, error))
        }
        return (destination, false)
    }

    private func RequireFile(path string) {
        if (File.GetAttributes(path) & FileAttributes.Directory) != FileAttributes.None {
            throw IOException("Atomic write requires a file destination: '$path'.")
        }
    }

    private func MissingLinkTarget(destination string, target string, cause Exception) FileNotFoundException ->
        FileNotFoundException("Cannot atomically write through symbolic link '$destination': target '$target' does not exist.",
            destination, cause)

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
                if !windows || retries == 3 || !IsRetryableWindowsError(e.HResult) { rethrow }
            }
            retries++
            delay(TimeSpan.FromMilliseconds(50 * retries))
        }
    }

    private func WaitForWindowsRetry(duration TimeSpan) {
        Thread.Sleep(duration)
    }

    private func IsRetryableWindowsError(hresult int32) bool {
        // HRESULT_FROM_WIN32 for access denied (5), sharing violation (32), and lock violation (33).
        return hresult == -2147024891 || hresult == -2147024864 || hresult == -2147024863
    }
}
