package Galaxy.Base.Processes

import Galaxy.Base.IO
import Microsoft.Win32.SafeHandles
import System
import System.IO
import System.Reflection.PortableExecutable
import System.Runtime.InteropServices

internal data struct ExecutableIdentity(Device uint64, Low uint64, High uint64, Change int64, ChangeNanoseconds int64) {
    internal func SameFile(other ExecutableIdentity) bool ->
        Device == other.Device && Low == other.Low && High == other.High
}

internal sealed class ExecutableImage : IDisposable {
    private let file FileStream
    internal let Path string
    internal let Identity ExecutableIdentity

    private init(path string, file FileStream, identity ExecutableIdentity) {
        Path = path
        this.file = file
        Identity = identity
    }

    internal prop SpawnPath string {
        get {
            // exec resolves the descriptor in the child before closing CLOEXEC descriptors.
            if OperatingSystem.IsLinux() {
                return "/proc/self/fd/${file.SafeFileHandle.DangerousGetHandle()}"
            }
            return if OperatingSystem.IsWindows() { WindowsImagePath(file.SafeFileHandle) } else { Path }
        }
    }

    internal func VerifyUnchanged() {
        if ReadIdentity(file.SafeFileHandle) != Identity {
            throw IOException("The process containment helper image changed.")
        }
        // Darwin has no descriptor-based exec. Windows opens the same explicit
        // path with a handle denying writes and deletion held across creation.
        if !OperatingSystem.IsLinux() {
            using let current = Open(Path)
            if current.Identity != Identity { throw IOException("The process containment helper path changed.") }
        }
    }

    public func Dispose() { file.Dispose() }

    shared {
        internal func OpenHelper(path string, hostPath string?) ExecutableImage {
            let image = Open(path)
            try {
                if hostPath == nil || !System.IO.Path.IsPathFullyQualified(hostPath) {
                    throw IOException("The embedding executable cannot be identified.")
                }
                using let host = Open(hostPath, false)
                if image.Identity.SameFile(host.Identity) {
                    throw IOException("The embedding executable cannot be used as the containment helper.")
                }
                return image
            } catch (error FileNotFoundException) {
                image.Dispose()
                throw IOException("The embedding executable cannot be identified.", error)
            } catch (error DirectoryNotFoundException) {
                image.Dispose()
                throw IOException("The embedding executable cannot be identified.", error)
            } catch (error Exception) {
                image.Dispose()
                rethrow
            }
        }

        internal func OpenVerified(path string, expected ExecutableIdentity) ExecutableImage {
            var image ExecutableImage
            try {
                image = Open(path)
            } catch (error Exception) when error is FileNotFoundException or DirectoryNotFoundException or
                                                 UnauthorizedAccessException or BadImageFormatException {
                throw IOException("The verified process containment helper is no longer usable.", error)
            }
            if image.Identity == expected { return image }
            image.Dispose()
            throw IOException("The verified process containment helper was replaced.")
        }

        internal func Open(path string, requireExecutable bool = true) ExecutableImage {
            let handle = OpenHandle(path, requireExecutable)
            try {
                let identity = ReadIdentity(handle)
                let file = FileStream(handle, FileAccess.Read)
                try {
                    if requireExecutable && OperatingSystem.IsWindows() {
                        using let image = PEReader(file, PEStreamOptions.LeaveOpen)
                        let headers = image.PEHeaders
                        let flags = headers.CoffHeader.Characteristics
                        if headers.PEHeader == nil || (flags & Characteristics.ExecutableImage) == 0 ||
                            (flags & Characteristics.Dll) != 0 {
                            throw IOException("The containment helper is not a Windows executable image.")
                        }
                        if !System.IO.Path.HasExtension(WindowsImagePath(handle)) {
                            throw IOException("The containment helper must name the executable image explicitly.")
                        }
                    }
                    return ExecutableImage(path, file, identity)
                } catch (error Exception) {
                    file.Dispose()
                    rethrow
                }
            } catch (error Exception) {
                handle.Dispose()
                rethrow
            }
        }

        private func OpenHandle(path string, executable bool) SafeFileHandle {
            if OperatingSystem.IsWindows() {
                return File.OpenHandle(path, FileMode.Open, FileAccess.Read,
                    if executable { FileShare.Read } else { FileShare.ReadWrite | FileShare.Delete })
            }
            let name = Marshal.StringToCoTaskMemUTF8(path)
            try {
                // O_RDONLY | O_CLOEXEC | O_NONBLOCK: an override can be a FIFO.
                let fd = if OperatingSystem.IsLinux() { LinuxOpen(name, 0x80800) } else { MacOpen(name, 0x1000004) }
                if fd < 0 {
                    let errno = Marshal.GetLastPInvokeError()
                    if errno == 2 || errno == 20 { throw FileNotFoundException("Executable image not found.", path) }
                    throw IOException("Cannot open the containment executable image (errno $errno).")
                }
                if OperatingSystem.IsLinux() && fd < 3 {
                    // SpawnGroup rewires descriptors 0–2 before resolving the exec path.
                    try {
                        let moved = LinuxFcntl(fd, 1030, 3) // F_DUPFD_CLOEXEC
                        if moved < 0 {
                            let errno = Marshal.GetLastPInvokeError()
                            throw IOException("Cannot move the containment executable descriptor (errno $errno).")
                        }
                        return SafeFileHandle(nint(moved), true)
                    } finally {
                        let _ = UnixSpawnNative.Close(fd)
                    }
                }
                return SafeFileHandle(nint(fd), true)
            } finally {
                Marshal.FreeCoTaskMem(name)
            }
        }

        private func ReadIdentity(handle SafeFileHandle) ExecutableIdentity {
            if OperatingSystem.IsWindows() {
                if WindowsFileId(handle, 18, out let id, uint32(Marshal.SizeOf[WindowsExecutableId]())) == 0 ||
                    WindowsFileBasic(handle, 0, out let basic, uint32(Marshal.SizeOf[WindowsExecutableBasic]())) == 0 ||
                    (id.Low == 0 && id.High == 0) {
                    throw IOException("Cannot identify the Windows executable image.")
                }
                return ExecutableIdentity(id.Volume, id.Low, id.High, basic.Change, 0)
            }
            let status = UnixFilePermissions.Read(handle)
            if (status.Mode & 0xF000) != 0x8000 || status.Inode == 0 {
                throw IOException("The containment executable image is not a regular file.")
            }
            return ExecutableIdentity(uint64(status.Device), uint64(status.Inode), 0,
                                      status.ChangeTime, status.ChangeTimeNanoseconds)
        }

        private func WindowsImagePath(handle SafeFileHandle) string {
            let capacity = 32768U
            let buffer = Marshal.AllocHGlobal(int32(capacity) * 2)
            try {
                let length = WindowsFinalPath(handle, buffer, capacity, 0)
                if length == 0 || length >= capacity { throw IOException("Cannot locate the Windows executable image.") }
                return Marshal.PtrToStringUni(buffer, int32(length))
            } finally {
                Marshal.FreeHGlobal(buffer)
            }
        }

        @DllImport("libc", EntryPoint: "open", SetLastError: true)
        private func LinuxOpen(path nint, flags int32) int32;

        @DllImport("libc", EntryPoint: "fcntl", SetLastError: true)
        private func LinuxFcntl(fd int32, command int32, minimum int32) int32;

        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "open", SetLastError: true)
        private func MacOpen(path nint, flags int32) int32;

        @DllImport("kernel32.dll", EntryPoint: "GetFileInformationByHandleEx", SetLastError: true)
        private func WindowsFileId(file SafeFileHandle, kind int32, out info WindowsExecutableId, size uint32) int32;

        @DllImport("kernel32.dll", EntryPoint: "GetFileInformationByHandleEx", SetLastError: true)
        private func WindowsFileBasic(file SafeFileHandle, kind int32, out info WindowsExecutableBasic, size uint32) int32;

        @DllImport("kernel32.dll", EntryPoint: "GetFinalPathNameByHandleW", ExactSpelling: true, SetLastError: true)
        private func WindowsFinalPath(file SafeFileHandle, path nint, capacity uint32, flags uint32) uint32;
    }
}

@StructLayout(LayoutKind.Sequential)
internal struct WindowsExecutableId {
    public var Volume uint64
    public var Low uint64
    public var High uint64
}

@StructLayout(LayoutKind.Explicit, Size: 40)
internal struct WindowsExecutableBasic {
    @FieldOffset(24)
    public var Change int64
}
