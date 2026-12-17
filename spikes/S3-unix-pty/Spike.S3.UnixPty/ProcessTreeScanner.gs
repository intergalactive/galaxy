package Spike.S3.UnixPty

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Runtime.InteropServices

public data class DescendantEntry(
    Pid int32,
    Depth int32,
    StartTimeToken string
)

internal data class ProcessSnapshotEntry(
    Pid int32,
    ParentPid int32,
    ProcessGroupId int32,
    SessionId int32,
    StartTimeToken string
)

public shared class ProcessTreeScanner {
    // Captures descendants of rootPid ordered deepest-first (bottom-up), excluding rootPid.
    // On Linux: reads ONLY /proc/<pid>/stat (never /proc/<pid>/cmdline).
    // On macOS: queries XNU libproc (proc_listpids + PROC_PIDTBSDINFO) with microsecond start-time identity.
    public func CaptureDescendantsDeepestFirst(rootPid int32) []DescendantEntry {
        return CaptureSessionDescendantsDeepestFirst(rootPid, -1, nil)
    }

    // Captures descendants reachable from rootPid as well as any surviving members of processGroupId
    // or sessionId (and their subtrees) from a single process-table snapshot. Caller must hold the
    // root's reap lock so rootPid/processGroupId/sessionId cannot be recycled during the scan.
    public func CaptureSessionDescendantsDeepestFirst(
        rootPid int32,
        processGroupId int32,
        sessionId int32?
    ) []DescendantEntry {
        if rootPid <= 1 {
            return Array.Empty[DescendantEntry]()
        }
        let snapshot = if OperatingSystem.IsLinux() {
            ReadProcessSnapshotLinux()
        } else if OperatingSystem.IsMacOS() {
            ReadProcessSnapshotMacOS()
        } else {
            Array.Empty[ProcessSnapshotEntry]()
        }
        return BuildDescendantTreeFromSnapshot(snapshot, rootPid, processGroupId, sessionId)
    }

    // Scans descendants of a previously captured non-root process, validating its identity
    // BOTH before and after traversal so PID reuse during the scan cannot inject an
    // unrelated process's children.
    public func TryCaptureDescendantsForVerifiedRoot(
        scanRoot DescendantEntry,
        out descendants []DescendantEntry
    ) bool {
        return TryCaptureDescendantsForVerifiedRoot(
            scanRoot,
            (entry DescendantEntry) -> IsMatchingProcessLive(entry),
            (pid int32) -> CaptureDescendantsDeepestFirst(pid),
            (entry DescendantEntry) -> MatchesCapturedIdentity(entry),
            out descendants
        )
    }

    public func TryCaptureDescendantsForVerifiedRoot(
        scanRoot DescendantEntry,
        isRootLive Func[DescendantEntry, bool],
        scanChildren Func[int32, []DescendantEntry],
        matchesRootIdentity Func[DescendantEntry, bool],
        out descendants []DescendantEntry
    ) bool {
        ArgumentNullException.ThrowIfNull(isRootLive)
        ArgumentNullException.ThrowIfNull(scanChildren)
        ArgumentNullException.ThrowIfNull(matchesRootIdentity)

        descendants = Array.Empty[DescendantEntry]()
        if scanRoot.Pid <= 1 || string.IsNullOrEmpty(scanRoot.StartTimeToken) {
            return false
        }
        if !isRootLive(scanRoot) {
            return false
        }
        let captured = scanChildren(scanRoot.Pid)
        if !matchesRootIdentity(scanRoot) {
            return false
        }
        descendants = captured
        return true
    }

    public func FormatDarwinStartTimeToken(startSec uint64, startUsec uint64) string {
        return startSec.ToString(CultureInfo.InvariantCulture) +
            "." +
            startUsec.ToString("D6", CultureInfo.InvariantCulture)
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
        return TryReadLinuxProcStatFull(pid, out state, out ppid, out _, out _, out startTime)
    }

    public func TryReadLinuxProcStatFull(
        pid int32,
        out state char,
        out ppid int32,
        out pgrp int32,
        out sid int32,
        out startTime string
    ) bool {
        state = '?'
        ppid = -1
        pgrp = -1
        sid = -1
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
            // After ') ': [0]=state(field 3), [1]=ppid(field 4), [2]=pgrp(field 5), [3]=session(field 6), ..., [19]=starttime(field 22).
            if parts.Length < 20 || parts[0].Length == 0 {
                return false
            }
            state = parts[0][0]
            if !int32.TryParse(parts[1], out ppid) {
                return false
            }
            if !int32.TryParse(parts[2], out pgrp) {
                return false
            }
            if !int32.TryParse(parts[3], out sid) {
                return false
            }
            startTime = parts[19]
            return startTime.Length > 0
        } catch (Exception) {
            return false
        }
    }

    private func ReadProcessSnapshotLinux() []ProcessSnapshotEntry {
        let entries = List[ProcessSnapshotEntry]()
        try {
            for entry in Directory.EnumerateDirectories("/proc") {
                let name = Path.GetFileName(entry)
                if !int32.TryParse(name, out let pid) || pid <= 1 {
                    continue
                }
                if TryReadLinuxProcStatFull(pid, out _, out let ppid, out let pgrp, out let sid, out let startTime) {
                    entries.Add(ProcessSnapshotEntry(pid, ppid, pgrp, sid, startTime))
                }
            }
        } catch (Exception) { }
        return entries.ToArray()
    }

    private func ReadProcessSnapshotMacOS() []ProcessSnapshotEntry {
        let entries = List[ProcessSnapshotEntry]()
        let pids = UnixPtyNative.ListDarwinPids(0, 0)
        for pid in pids {
            if pid <= 1 {
                continue
            }
            if UnixPtyNative.TryGetDarwinProcInfo(
                pid,
                out let ppid,
                out let pgid,
                out let sid,
                out _,
                out let startSec,
                out let startUsec
            ) {
                let token = FormatDarwinStartTimeToken(startSec, startUsec)
                entries.Add(ProcessSnapshotEntry(pid, ppid, pgid, sid, token))
            }
        }
        return entries.ToArray()
    }

    private func BuildDescendantTreeFromSnapshot(
        snapshot []ProcessSnapshotEntry,
        rootPid int32,
        processGroupId int32,
        sessionId int32?
    ) []DescendantEntry {
        let childrenByParent = Dictionary[int32, List[ProcessSnapshotEntry]]()
        let sessionMembers = Dictionary[int32, ProcessSnapshotEntry]()

        for proc in snapshot {
            if !childrenByParent.TryGetValue(proc.ParentPid, out let list) {
                let created = List[ProcessSnapshotEntry]()
                childrenByParent[proc.ParentPid] = created
                created.Add(proc)
            } else {
                list.Add(proc)
            }

            if proc.Pid != rootPid {
                let matchesPgrp = processGroupId > 1 && proc.ProcessGroupId == processGroupId
                let matchesSid = sessionId != nil && sessionId.Value > 1 && proc.SessionId == sessionId.Value
                if matchesPgrp || matchesSid {
                    sessionMembers[proc.Pid] = proc
                }
            }
        }

        let visited = HashSet[int32]()
        let _ = visited.Add(rootPid)
        let queue = Queue[DescendantEntry]()
        let descendants = List[DescendantEntry]()

        // Phase 1: walk direct parent->child links starting from rootPid.
        queue.Enqueue(DescendantEntry(rootPid, 0, ""))
        DrainBfsQueue(queue, childrenByParent, visited, descendants)

        // Phase 2: seed surviving session/group members whose parent is no longer in the session
        // (e.g. reparented to PID 1 or subreaper after root exit) so relative subtree depths hold.
        for kv in sessionMembers {
            let member = kv.Value
            if !visited.Contains(member.Pid) && !sessionMembers.ContainsKey(member.ParentPid) {
                if visited.Add(member.Pid) {
                    let seed = DescendantEntry(member.Pid, 1, member.StartTimeToken)
                    descendants.Add(seed)
                    queue.Enqueue(seed)
                }
            }
        }
        DrainBfsQueue(queue, childrenByParent, visited, descendants)

        // Phase 3: catch any remaining unvisited session/group members.
        for kv in sessionMembers {
            let member = kv.Value
            if visited.Add(member.Pid) {
                let seed = DescendantEntry(member.Pid, 1, member.StartTimeToken)
                descendants.Add(seed)
                queue.Enqueue(seed)
            }
        }
        DrainBfsQueue(queue, childrenByParent, visited, descendants)

        SortDeepestFirst(descendants)
        return descendants.ToArray()
    }

    private func DrainBfsQueue(
        queue Queue[DescendantEntry],
        childrenByParent Dictionary[int32, List[ProcessSnapshotEntry]],
        visited HashSet[int32],
        descendants List[DescendantEntry]
    ) {
        while queue.Count > 0 {
            let current = queue.Dequeue()
            if childrenByParent.TryGetValue(current.Pid, out let children) {
                for child in children {
                    if visited.Add(child.Pid) {
                        let next = DescendantEntry(child.Pid, current.Depth + 1, child.StartTimeToken)
                        descendants.Add(next)
                        queue.Enqueue(next)
                    }
                }
            }
        }
    }

    private func TryReadMacOSStartTimeToken(pid int32) string? {
        if UnixPtyNative.TryGetDarwinProcInfo(
            pid,
            out _,
            out _,
            out _,
            out _,
            out let startSec,
            out let startUsec
        ) {
            return FormatDarwinStartTimeToken(startSec, startUsec)
        }
        return nil
    }

    private func IsMacOSZombie(pid int32) bool {
        if UnixPtyNative.TryGetDarwinProcInfo(
            pid,
            out _,
            out _,
            out _,
            out let isZombie,
            out _,
            out _
        ) {
            return isZombie
        }
        return false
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
