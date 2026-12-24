package Galaxy.Base.Processes

import System
import System.IO
import System.Runtime.InteropServices
import System.Text

internal sealed class ContainmentSocketPath : IDisposable {
    internal let Name string
    private let privateDirectory string?

    internal init(name string, unixDirectory string?, suffixBytes int32 = 0) {
        if OperatingSystem.IsWindows() {
            Name = name
            return
        }
        let directory = unixDirectory ?? Path.GetFullPath(Path.GetTempPath())
        if !Path.IsPathFullyQualified(directory) {
            throw ArgumentException("The containment socket directory must be absolute.", nameof(unixDirectory))
        }
        let preferred = Path.Combine(directory, name)
        // sockaddr_un.sun_path includes the terminating NUL.
        let capacity = if OperatingSystem.IsMacOS() { 104 } else { 108 }
        if Encoding.UTF8.GetByteCount(preferred) + suffixBytes < capacity {
            Name = preferred
            return
        }
        privateDirectory = CreateShortDirectory()
        Name = Path.Combine(privateDirectory, name)
    }

    public func Dispose() {
        if let directory = privateDirectory {
            // Never remove files left by another process or remove recursively.
            try {
                Directory.Delete(directory)
            } catch (IOException) { }
              catch (UnauthorizedAccessException) { }
        }
    }

    shared {
        private func CreateShortDirectory() string {
            // Use the short system location rather than the overridable TMPDIR.
            // mkdtemp creates the directory atomically with owner-only permissions.
            let template = Marshal.StringToCoTaskMemUTF8("/tmp/gx-XXXXXXXXXXXX")
            try {
                let result = if OperatingSystem.IsMacOS() { MacMakeDirectory(template) } else { LinuxMakeDirectory(template) }
                if result == 0 { throw IOException("Could not create a private containment socket directory.") }
                return Marshal.PtrToStringUTF8(result)!!
            } finally {
                Marshal.FreeCoTaskMem(template)
            }
        }

        @DllImport("libc", EntryPoint: "mkdtemp")
        private func LinuxMakeDirectory(template nint) nint;

        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "mkdtemp")
        private func MacMakeDirectory(template nint) nint;
    }
}
