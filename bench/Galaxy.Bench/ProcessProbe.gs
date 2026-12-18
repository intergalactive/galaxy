package Galaxy.Bench

import System
import System.ComponentModel
import System.Diagnostics
import System.Globalization
import System.IO
import System.Runtime.InteropServices

public data class ProcessSnapshot(RssBytes int64, ThreadCount int32)

public shared class ProcessProbe {
    public func Read(child Process) ProcessSnapshot {
        if OperatingSystem.IsLinux() {
            return ReadLinux(child.Id)
        }
        if OperatingSystem.IsMacOS() {
            let size = Marshal.SizeOf[ProcTaskInfo]()
            if ProcPidInfo(child.Id, ProcPidTaskInfo, 0, out let task, size) != size {
                throw Win32Exception(Marshal.GetLastWin32Error(), "proc_pidinfo(PROC_PIDTASKINFO) failed for PID ${child.Id}.")
            }
            return ProcessSnapshot(task.ResidentSize, task.ThreadCount)
        }
        if OperatingSystem.IsWindows() {
            child.Refresh()
            return ProcessSnapshot(child.WorkingSet64, child.Threads.Count)
        }
        throw PlatformNotSupportedException("No RSS/thread probe for ${RuntimeInformation.OSDescription}.")
    }

    private func ReadLinux(pid int32) ProcessSnapshot {
        let path = "/proc/$pid/status"
        var rss int64 = -1
        var threads int32 = -1
        for line in File.ReadLines(path) {
            if line.StartsWith("VmRSS:", StringComparison.Ordinal) && line.EndsWith(" kB", StringComparison.Ordinal) {
                let kb = line.Substring(6, line.Length - 9).Trim()
                rss = int64.Parse(kb, CultureInfo.InvariantCulture) * 1024
            } else if line.StartsWith("Threads:", StringComparison.Ordinal) {
                threads = int32.Parse(line.Substring(8).Trim(), CultureInfo.InvariantCulture)
            }
        }
        if rss < 0 || threads <= 0 {
            throw InvalidDataException("Missing VmRSS or Threads in $path.")
        }
        return ProcessSnapshot(rss, threads)
    }

    private const ProcPidTaskInfo int32 = 4

    @DllImport("/usr/lib/libproc.dylib", EntryPoint: "proc_pidinfo", SetLastError: true)
    private func ProcPidInfo(pid int32, flavor int32, arg uint64, out info ProcTaskInfo, size int32) int32;
}

// Darwin <sys/proc_info.h>: proc_taskinfo has six 64-bit and twelve 32-bit fields.
@StructLayout(LayoutKind.Explicit, Size: 96)
internal struct ProcTaskInfo {
    @FieldOffset(8)
    public var ResidentSize int64
    @FieldOffset(84)
    public var ThreadCount int32
}
