package Spike.S3.UnixPty

import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Runtime.InteropServices

public data class DescendantEntry(
    Pid int32,
    Depth int32,
    StartTimeToken string
)

public shared class ProcessTreeScanner {
    // Captures descendants of rootPid ordered deepest-first (bottom-up), excluding rootPid.
    // On Linux: reads ONLY /proc/<pid>/stat (never /proc/<pid>/cmdline).
    // On macOS: recursively queries /usr/bin/pgrep -P <pid> and captures lstart identity.
    public func CaptureDescendantsDeepestFirst(rootPid int32) []DescendantEntry {
        if rootPid <= 1 {
            return Array.Empty[DescendantEntry]()
        }
        if OperatingSystem.IsLinux() {
            return CaptureDescendantsLinux(rootPid)
        }
        if OperatingSystem.IsMacOS() {
            return CaptureDescendantsMacOS(rootPid)
        }
        return Array.Empty[DescendantEntry]()
    }

    public func TryReadProcessStartTimeToken(pid int32) string? {
        if pid <= 1 {
            return nil
        }
        if OperatingSystem.IsLinux() {
            if TryReadLinuxProcStat(pid, out _, out _, out let startTime) {
                return startTime
            }
            return nil
        }
        if OperatingSystem.IsMacOS() {
            return TryReadMacOSStartTimeToken(pid)
        }
        return nil
    }

    // Validates that pid still refers to the same process instance captured earlier (prevents PID reuse kills).
    public func MatchesCapturedIdentity(entry DescendantEntry) bool {
        if entry.Pid <= 1 || string.IsNullOrEmpty(entry.StartTimeToken) {
            return false
        }
        let current = TryReadProcessStartTimeToken(entry.Pid)
        return current != nil && string.Equals(current, entry.StartTimeToken, StringComparison.Ordinal)
    }

    public func IsMatchingProcessLive(entry DescendantEntry) bool {
        if !MatchesCapturedIdentity(entry) {
            return false
        }
        return !IsZombie(entry.Pid)
    }

    public func IsProcessPresent(pid int32) bool {
        if pid <= 1 {
            return false
        }
        if OperatingSystem.IsLinux() {
            if File.Exists("/proc/$pid/stat") {
                return true
            }
        }
        let rc = UnixPtyNative.Kill(pid, 0)
        if rc == 0 {
            return true
        }
        let err = Marshal.GetLastPInvokeError()
        return err != UnixPtyNative.Esrch
    }

    public func IsZombie(pid int32) bool {
        if pid <= 1 {
            return false
        }
        if OperatingSystem.IsLinux() {
            if TryReadLinuxProcStat(pid, out let state, out _, out _) {
                return state == 'Z'
            }
            return false
        }
        if OperatingSystem.IsMacOS() {
            return IsMacOSZombie(pid)
        }
        return false
    }

    public func TryReadLinuxProcStat(pid int32, out state char, out ppid int32, out startTime string) bool {
        state = '?'
        ppid = -1
        startTime = ""
        let statPath = "/proc/$pid/stat"
        try {
            if !File.Exists(statPath) {
                return false
            }
            let content = File.ReadAllText(statPath)
            let lastParen = content.LastIndexOf(')')
            if lastParen < 0 || lastParen + 2 >= content.Length {
                return false
            }
            let tail = content.Substring(lastParen + 2)
            let parts = tail.Split(' ', StringSplitOptions.RemoveEmptyEntries)
            // After ') ': [0]=state(field 3), [1]=ppid(field 4), ..., [19]=starttime(field 22).
            if parts.Length < 20 || parts[0].Length == 0 {
                return false
            }
            state = parts[0][0]
            if !int32.TryParse(parts[1], out ppid) {
                return false
            }
            startTime = parts[19]
            return startTime.Length > 0
        } catch (Exception) {
            return false
        }
    }

    private func CaptureDescendantsLinux(rootPid int32) []DescendantEntry {
        let childrenByParent = Dictionary[int32, List[(int32, string)]]()
        try {
            for entry in Directory.EnumerateDirectories("/proc") {
                let name = Path.GetFileName(entry)
                if !int32.TryParse(name, out let pid) || pid <= 1 {
                    continue
                }
                if TryReadLinuxProcStat(pid, out _, out let ppid, out let startTime) {
                    if !childrenByParent.TryGetValue(ppid, out let list) {
                        let created = List[(int32, string)]()
                        childrenByParent[ppid] = created
                        created.Add((pid, startTime))
                    } else {
                        list.Add((pid, startTime))
                    }
                }
            }
        } catch (Exception) { }

        let visited = HashSet[int32]()
        let _ = visited.Add(rootPid)
        let queue = Queue[DescendantEntry]()
        queue.Enqueue(DescendantEntry(rootPid, 0, ""))
        let descendants = List[DescendantEntry]()

        while queue.Count > 0 {
            let current = queue.Dequeue()
            if childrenByParent.TryGetValue(current.Pid, out let children) {
                for (childPid, childStartTime) in children {
                    if visited.Add(childPid) {
                        let next = DescendantEntry(childPid, current.Depth + 1, childStartTime)
                        descendants.Add(next)
                        queue.Enqueue(next)
                    }
                }
            }
        }

        SortDeepestFirst(descendants)
        return descendants.ToArray()
    }

    private func CaptureDescendantsMacOS(rootPid int32) []DescendantEntry {
        let visited = HashSet[int32]()
        let _ = visited.Add(rootPid)
        let queue = Queue[DescendantEntry]()
        queue.Enqueue(DescendantEntry(rootPid, 0, ""))
        let descendants = List[DescendantEntry]()

        while queue.Count > 0 {
            let current = queue.Dequeue()
            let children = QueryMacOSDirectChildren(current.Pid)
            for childPid in children {
                if visited.Add(childPid) {
                    let startToken = TryReadMacOSStartTimeToken(childPid) ?? ""
                    let next = DescendantEntry(childPid, current.Depth + 1, startToken)
                    descendants.Add(next)
                    queue.Enqueue(next)
                }
            }
        }

        SortDeepestFirst(descendants)
        return descendants.ToArray()
    }

    private func TryReadMacOSStartTimeToken(pid int32) string? {
        try {
            let psi = ProcessStartInfo("/bin/ps")
            psi.UseShellExecute = false
            psi.RedirectStandardOutput = true
            psi.RedirectStandardError = true
            psi.ArgumentList.Add("-o")
            psi.ArgumentList.Add("lstart=")
            psi.ArgumentList.Add("-p")
            psi.ArgumentList.Add(pid.ToString())

            using let proc = Process.Start(psi)
            if proc == nil {
                return nil
            }
            let output = proc.StandardOutput.ReadToEnd().Trim()
            let _ = proc.WaitForExit(3000)
            return if output.Length > 0 { output } else { nil }
        } catch (Exception) {
            return nil
        }
    }

    private func QueryMacOSDirectChildren(parentPid int32) []int32 {
        let result = List[int32]()
        try {
            let psi = ProcessStartInfo("/usr/bin/pgrep")
            psi.UseShellExecute = false
            psi.RedirectStandardOutput = true
            psi.RedirectStandardError = true
            psi.ArgumentList.Add("-P")
            psi.ArgumentList.Add(parentPid.ToString())

            using let proc = Process.Start(psi)
            if proc == nil {
                return Array.Empty[int32]()
            }
            let output = proc.StandardOutput.ReadToEnd()
            let _ = proc.WaitForExit(3000)

            for rawLine in output.Split('\n') {
                let line = rawLine.Trim()
                if line.Length > 0 && int32.TryParse(line, out let pid) && pid > 1 {
                    result.Add(pid)
                }
            }
        } catch (Exception) { }
        return result.ToArray()
    }

    private func IsMacOSZombie(pid int32) bool {
        try {
            let psi = ProcessStartInfo("/bin/ps")
            psi.UseShellExecute = false
            psi.RedirectStandardOutput = true
            psi.RedirectStandardError = true
            psi.ArgumentList.Add("-o")
            psi.ArgumentList.Add("stat=")
            psi.ArgumentList.Add("-p")
            psi.ArgumentList.Add(pid.ToString())

            using let proc = Process.Start(psi)
            if proc == nil {
                return false
            }
            let output = proc.StandardOutput.ReadToEnd().Trim()
            let _ = proc.WaitForExit(3000)
            return output.Length > 0 && output[0] == 'Z'
        } catch (Exception) {
            return false
        }
    }

    private func SortDeepestFirst(entries List[DescendantEntry]) {
        entries.Sort((a DescendantEntry, b DescendantEntry) -> {
            let cmp = b.Depth.CompareTo(a.Depth)
            if cmp != 0 {
                return cmp
            }
            return b.Pid.CompareTo(a.Pid)
        })
    }
}
