package Galaxy.Base.Processes

import Galaxy.Base.IO
import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Runtime.InteropServices
import System.Text

internal shared class LinuxProcfs {
    private const NoSuchFile int32 = 2 // ENOENT
    private const NoSuchProcess int32 = 3 // ESRCH

    private func IsDisappearance(errno int32) bool -> errno == NoSuchFile || errno == NoSuchProcess

    internal func ReadText(path string, read Func[string, string]? = nil) string? {
        try {
            return if read == nil { ReadNativeText(path) } else { read(path) }
        } catch (error IOException) when IsDisappearance(error.HResult) {
            return nil
        }
    }

    internal func ReadThreadChildren(thread string) string? {
        try {
            return ReadNativeText("$thread/children")
        } catch (error IOException) when error.HResult == NoSuchProcess {
            return nil
        } catch (error IOException) when error.HResult == NoSuchFile {
            // A missing children file is not proof of exit if its thread is still present.
            let directory = OpenDirectory(thread)
            if directory == IntPtr.Zero { return nil }
            let _ = CloseDir(directory)
            rethrow
        }
    }

    internal func ReadTaskDirectories(path string) List[string] {
        let threads = List[string]()
        let directory = OpenDirectory(path)
        if directory == IntPtr.Zero { return threads }
        try {
            for {
                let result = ReadDir(directory, out let entry)
                // The runtime's native shim returns -1 at EOF, or the raw errno on failure.
                if result == -1 || IsDisappearance(result) { return threads }
                if result != 0 { throw Failure("scan", path, result) }
                let name = Marshal.PtrToStringUTF8(entry.Name)
                if Int32.TryParse(name, NumberStyles.None, CultureInfo.InvariantCulture, out _) {
                    threads.Add("$path/$name")
                }
            }
        } finally {
            let _ = CloseDir(directory)
        }
    }

    private func OpenDirectory(path string) nint {
        let directory = OpenDir(path)
        if directory == IntPtr.Zero {
            let errno = Marshal.GetLastPInvokeError()
            if !IsDisappearance(errno) { throw Failure("open", path, errno) }
        }
        return directory
    }

    private func ReadNativeText(path string) string {
        let fd = OpenFile(path, UnixFilePermissions.OpenCloseOnExec, 0)
        if fd == IntPtr(-1) { throw Failure("open", path, Marshal.GetLastPInvokeError()) }
        using let handle = SafeFileHandle(fd, true)
        using let contents = MemoryStream()
        let buffer = [4096]uint8
        for {
            let length = ReadFile(handle, buffer, buffer.Length)
            if length < 0 { throw Failure("read", path, Marshal.GetLastPInvokeError()) }
            if length == 0 { return Encoding.UTF8.GetString(contents.GetBuffer(), 0, int32(contents.Length)) }
            contents.Write(buffer, 0, length)
        }
    }

    // Managed file APIs can map both ENOENT and ENOTDIR to DirectoryNotFoundException.
    private func Failure(operation string, path string, errno int32) IOException ->
        IOException("Could not $operation procfs entry '$path' (errno $errno).", errno)

    @DllImport("System.Native", EntryPoint: "SystemNative_Open", CharSet: CharSet.Ansi, SetLastError: true)
    private func OpenFile(path string, flags int32, mode int32) nint;
    @DllImport("System.Native", EntryPoint: "SystemNative_Read", SetLastError: true)
    private func ReadFile(fd SafeFileHandle, @Out buffer []uint8, length int32) int32;
    @DllImport("System.Native", EntryPoint: "SystemNative_OpenDir", CharSet: CharSet.Ansi, SetLastError: true)
    private func OpenDir(path string) nint;
    @DllImport("System.Native", EntryPoint: "SystemNative_ReadDir")
    private func ReadDir(directory nint, out entry ProcfsDirectoryEntry) int32;
    @DllImport("System.Native", EntryPoint: "SystemNative_CloseDir")
    private func CloseDir(directory nint) int32;
}

@StructLayout(LayoutKind.Sequential)
internal struct ProcfsDirectoryEntry {
    public var Name nint
    public var NameLength int32
    public var InodeType int32
}
