package Galaxy.Runtime

import Galaxy.Base.IO
import System
import System.Diagnostics.CodeAnalysis
import System.Globalization
import System.IO
import System.Runtime.InteropServices
import System.Text

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Base.Tests")

internal unsafe sealed class RuntimeModule {
    shared {
        internal prop Path string {
            get {
                try { return Locate() }
                catch (DllNotFoundException) { return "" }
                catch (EntryPointNotFoundException) { return "" }
                catch (IOException) { return "" }
                catch (UnauthorizedAccessException) { return "" }
            }
        }

        @UnconditionalSuppressMessage("SingleFile", "IL3000", Justification: "An empty managed location uses the native module address instead.")
        private func Locate() string {
            let managed = typeof(RuntimeHost).Assembly.Location
            if managed.Length != 0 { return managed }
            let address = nint(&RuntimeModule.Anchor)
            if OperatingSystem.IsWindows() {
                // FROM_ADDRESS | UNCHANGED_REFCOUNT: use the loaded module, not the process executable.
                if GetModuleHandleEx(6U, address, out let module) == 0 { return "" }
                let capacity = 32768U
                let path = Marshal.AllocHGlobal(int32(capacity) * 2)
                try {
                    let length = GetModuleFileName(module, path, capacity)
                    return if length == 0 || length >= capacity { "" } else { Marshal.PtrToStringUni(path, int32(length)) }
                } finally {
                    Marshal.FreeHGlobal(path)
                }
            }
            var image ModuleInfo
            if OperatingSystem.IsLinux() {
                try {
                    if LinuxDladdr(address, out image) == 0 { return "" }
                } catch (DllNotFoundException) {
                    if LibcDladdr(address, out image) == 0 { return "" }
                }
            } else if OperatingSystem.IsMacOS() {
                if MacDladdr(address, out image) == 0 { return "" }
            } else { return "" }
            let name = Marshal.PtrToStringUTF8(image.Name) ?? ""
            // The loader may retain a relative spelling from dlopen. Recover
            // the mapped file's name from the OS, not the current directory.
            if System.IO.Path.IsPathFullyQualified(name) { return name }
            return MappedImagePath(address)
        }

        internal func MappedImagePath(address nint) string ->
            if OperatingSystem.IsLinux() { LinuxMappedPath(address) } else { MacMappedPath(address) }

        private func LinuxMappedPath(address nint) string {
            // Only LF delimits a maps record; a pathname may contain a literal CR.
            for line in File.ReadAllText("/proc/self/maps").Split('\n') {
                let path = MappedPath(line, uint64(address))
                if path != nil { return path }
            }
            return ""
        }

        private func MappedPath(line string, address uint64) string? {
            let dash = line.IndexOf('-')
            let end = line.IndexOf(' ')
            if dash <= 0 || end <= dash ||
                !uint64.TryParse(line.AsSpan(0, dash), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out let start) ||
                !uint64.TryParse(line.AsSpan(dash + 1, end - dash - 1), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out let limit) ||
                address < start || address >= limit { return nil }
            let fields = line.Split(' ', 6, StringSplitOptions.RemoveEmptyEntries)
            if fields.Length != 6 || !fields[5].StartsWith('/') || fields[5].Contains('\uFFFD') ||
                fields[5].EndsWith(" (deleted)", StringComparison.Ordinal) ||
                !uint64.TryParse(fields[4], NumberStyles.None, CultureInfo.InvariantCulture, out let inode) ||
                inode == 0 { return nil }
            let device = fields[3].Split(':')
            if device.Length != 2 ||
                !uint32.TryParse(device[0], NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out let major) ||
                !uint32.TryParse(device[1], NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out let minor) { return nil }
            // Pack Linux's hexadecimal major/minor fields into the stat device number.
            let deviceNumber = uint64(minor & 0xFFu) | (uint64(major & 0xFFFu) << 8) |
                (uint64(minor & 0xFFFFFF00u) << 12) | (uint64(major & 0xFFFFF000u) << 32)
            return RecoverLinuxPath(fields[5], inode, deviceNumber)
        }

        private func RecoverLinuxPath(display string, inode uint64, device uint64) string? {
            // maps renders a newline and a literal \012 identically. Check every
            // spelling within a fixed budget and accept exactly one identity match.
            let parts = display.Split("\\012", StringSplitOptions.None)
            if parts.Length > 7 { return nil }
            var match string? = nil
            for variant in 0 ... (1 << (parts.Length - 1)) {
                let path = StringBuilder(parts[0])
                for i in 1 ... parts.Length {
                    path.Append(if (variant & (1 << (i - 1))) == 0 { "\n" } else { "\\012" }).Append(parts[i])
                }
                let candidate = path.ToString()
                try {
                    // maps reports the mapped dentry, not a symlink used to open it.
                    if let status = UnixFilePermissions.ReadLink(candidate) {
                        if uint64(status.Inode) == inode && uint64(status.Device) == device {
                            if match != nil { return nil }
                            match = candidate
                        }
                    }
                } catch (IOException) {
                    return nil
                }
            }
            return match
        }

        private func MacMappedPath(address nint) string {
            let capacity = 4096U
            let path = Marshal.AllocHGlobal(int32(capacity))
            try {
                let length = MacRegionFileName(Environment.ProcessId, uint64(address), path, capacity)
                if length <= 0 || uint32(length) >= capacity { return "" }
                let name = Marshal.PtrToStringUTF8(path) ?? ""
                return if System.IO.Path.IsPathFullyQualified(name) { name } else { "" }
            } finally {
                Marshal.FreeHGlobal(path)
            }
        }

        @UnmanagedCallersOnly
        private func Anchor() { }

        @DllImport("kernel32.dll", EntryPoint: "GetModuleHandleExW", ExactSpelling: true)
        private func GetModuleHandleEx(flags uint32, address nint, out module nint) int32;

        @DllImport("kernel32.dll", EntryPoint: "GetModuleFileNameW", ExactSpelling: true, CharSet: CharSet.Unicode)
        private func GetModuleFileName(module nint, path nint, capacity uint32) uint32;

        @DllImport("libdl.so.2", EntryPoint: "dladdr")
        private func LinuxDladdr(address nint, out info ModuleInfo) int32;

        @DllImport("libc", EntryPoint: "dladdr")
        private func LibcDladdr(address nint, out info ModuleInfo) int32;

        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "dladdr")
        private func MacDladdr(address nint, out info ModuleInfo) int32;

        @DllImport("/usr/lib/libproc.dylib", EntryPoint: "proc_regionfilename")
        private func MacRegionFileName(pid int32, address uint64, path nint, capacity uint32) int32;
    }

    @StructLayout(LayoutKind.Sequential)
    private struct ModuleInfo {
        public var Name nint
        public var BaseAddress nint
        public var SymbolName nint
        public var SymbolAddress nint
    }
}
