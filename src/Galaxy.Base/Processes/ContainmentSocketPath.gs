package Galaxy.Base.Processes

import System
import System.IO
import System.IO.Pipes
import System.Runtime.InteropServices
import System.Text

internal sealed class ContainmentSocketPath : IDisposable {
    internal let Name string
    private var privateDirectory string?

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

    internal func OpenServer(suffix string, direction PipeDirection) NamedPipeServerStream {
        let endpoint = Name + suffix
        let pipe = NamedPipeServerStream(endpoint, direction, 1, PipeTransmissionMode.Byte,
                                         PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly)
        try {
            if privateDirectory != nil {
                File.SetUnixFileMode(endpoint, UnixFileMode.UserRead | UnixFileMode.UserWrite)
            }
            return pipe
        } catch (Exception) {
            pipe.Dispose()
            rethrow
        }
    }

    internal func UnlinkConnected(suffixes []string) {
        if let directory = privateDirectory {
            for suffix in suffixes {
                File.Delete(Name + suffix)
            }
            Directory.Delete(directory)
            privateDirectory = nil
        }
    }

    public func Dispose() {
        if let directory = privateDirectory {
            // Never remove files left by another process or remove recursively.
            try {
                Directory.Delete(directory)
                privateDirectory = nil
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
                let directory = Marshal.PtrToStringUTF8(result)!!
                try {
                    File.SetUnixFileMode(directory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute)
                    return directory
                } catch (Exception) {
                    Directory.Delete(directory)
                    rethrow
                }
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
