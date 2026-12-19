package Galaxy.Sdk

import Galaxy.Base.Strings
import Microsoft.Win32.SafeHandles
import System
import System.IO
import System.Runtime.InteropServices

internal shared class SdkWorkingDirectory {
    internal func Resolve(configured string?, windows bool) string {
        let path = configured ?? Directory.GetCurrentDirectory()
        try {
            let resolved = Path.GetFullPath(path)
            if (File.GetAttributes(resolved) & FileAttributes.Directory) == 0 {
                throw Error(StringKeys.S16_005, path)
            }
            if windows {
                // Open a directory for traversal, not enumeration.
                using let directory = OpenDirectory(resolved, 0x20, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)
                if directory.IsInvalid {
                    let code = Marshal.GetLastWin32Error()
                    throw Error(code == 2 || code == 3 || code == 267 ? StringKeys.S16_005 : StringKeys.S16_006, path)
                }
            } else {
                let mac = RuntimeInformation.IsOSPlatform(OSPlatform.OSX)
                using let native = SdkNativeStringVector([]string{resolved})
                let status = mac ? MacAccess(-2, native.First, 1, 0x10) : LinuxAccess(-100, native.First, 1, 0x200)
                if status != 0 {
                    let code = Marshal.GetLastWin32Error()
                    throw Error(code == 2 || code == 20 ? StringKeys.S16_005 : StringKeys.S16_006, path)
                }
            }
            return resolved
        } catch (FileNotFoundException) {
            throw Error(StringKeys.S16_005, path)
        } catch (DirectoryNotFoundException) {
            throw Error(StringKeys.S16_005, path)
        } catch (UnauthorizedAccessException) {
            throw Error(StringKeys.S16_006, path)
        } catch (IOException) {
            throw Error(StringKeys.S16_006, path)
        }
    }

    private func Error(id string, path string) GalaxyStartupException ->
        GalaxyStartupException(InterfaceStrings.Format(id, []StringSlot{StringSlot("path", path)}))

    @DllImport("kernel32.dll", EntryPoint: "CreateFileW", CharSet: CharSet.Unicode, ExactSpelling: true, SetLastError: true)
    private func OpenDirectory(path string, access uint32, share uint32, security nint, disposition uint32,
                               flags uint32, template nint) SafeFileHandle;
    @DllImport("libc", EntryPoint: "faccessat", SetLastError: true)
    private func LinuxAccess(directory int32, path nint, mode int32, flags int32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "faccessat", SetLastError: true)
    private func MacAccess(directory int32, path nint, mode int32, flags int32) int32;
}
