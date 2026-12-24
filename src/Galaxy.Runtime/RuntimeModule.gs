package Galaxy.Runtime

import System
import System.Diagnostics.CodeAnalysis
import System.Runtime.InteropServices

internal unsafe sealed class RuntimeModule {
    shared {
        internal prop Path string {
            get {
                try { return Locate() }
                catch (DllNotFoundException) { return "" }
                catch (EntryPointNotFoundException) { return "" }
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
            return if System.IO.Path.IsPathFullyQualified(name) { name } else { "" }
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
    }

    @StructLayout(LayoutKind.Sequential)
    private struct ModuleInfo {
        public var Name nint
        public var BaseAddress nint
        public var SymbolName nint
        public var SymbolAddress nint
    }
}
