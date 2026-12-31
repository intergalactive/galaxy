package Galaxy.Base.Processes

import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.Runtime.InteropServices

internal shared class ProcessAncestors {
    internal func Capture() HashSet[int32]? {
        let windows = if OperatingSystem.IsWindows() { WindowsParents() } else { nil }
        let seen = HashSet[int32]()
        var pid = Environment.ProcessId
        while pid > 1 {
            if !seen.Add(pid) { return nil }
            if OperatingSystem.IsWindows() {
                if windows == nil { return nil }
                if !windows.TryGetValue(pid, out let parent) { break }
                pid = parent
            } else {
                let identity = if OperatingSystem.IsMacOS() { UnixTree.ReadMacIdentity(pid).Identity }
                               else { UnixTree.ReadLinuxIdentity(pid) }
                if identity == nil { return nil }
                pid = identity.Parent
            }
        }
        return seen
    }

    private func WindowsParents() Dictionary[int32, int32]? {
        using let snapshot = Snapshot(2, 0)
        if snapshot.IsInvalid { return nil }
        let parents = Dictionary[int32, int32]()
        // PROCESSENTRY32W has a pointer-sized heap field and a 260 UTF-16 character name.
        let size = if IntPtr.Size == 8 { 568 } else { 556 }
        let entry = Marshal.AllocHGlobal(size)
        try {
            Marshal.WriteInt32(entry, size)
            if !First(snapshot, entry) { return nil }
            for {
                let pid = Marshal.ReadInt32(entry, 8)
                parents[pid] = Marshal.ReadInt32(entry, if IntPtr.Size == 8 { 32 } else { 24 })
                if !Next(snapshot, entry) {
                    return if Marshal.GetLastPInvokeError() == 18 { parents } else { nil }
                }
            }
        } finally { Marshal.FreeHGlobal(entry) }
    }

    @DllImport("kernel32", EntryPoint: "CreateToolhelp32Snapshot", ExactSpelling: true, SetLastError: true)
    private func Snapshot(flags uint32, pid uint32) SafeFileHandle;
    @DllImport("kernel32", EntryPoint: "Process32FirstW", ExactSpelling: true, SetLastError: true)
    private func First(snapshot SafeFileHandle, entry nint) bool;
    @DllImport("kernel32", EntryPoint: "Process32NextW", ExactSpelling: true, SetLastError: true)
    private func Next(snapshot SafeFileHandle, entry nint) bool;
}
