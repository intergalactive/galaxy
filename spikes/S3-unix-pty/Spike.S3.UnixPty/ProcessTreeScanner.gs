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

public data class ProcessSnapshotEntry(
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
        return CaptureSessionDescendantsDeepestFirst(rootPid, -1, nil, nil, Array.Empty[DescendantEntry]())
    }

    // Captures descendants reachable from rootPid as well as any surviving members of processGroupId
    // or sessionId (and their subtrees) from a single process-table snapshot. Caller must hold the
    // root reservation, or omit the group/session seeds and verify the live root independently.
    internal func CaptureSessionDescendantsDeepestFirst(
        rootPid int32,
        processGroupId int32,
        sessionId int32?,
        sessionStart string?,
        tracked []DescendantEntry,
        adoptionRootPid int32 = -1,
        isRootStillBound Func[bool]? = nil
    ) []DescendantEntry {
        return CaptureVerifiedDescendants(
            rootPid, processGroupId, sessionId, sessionStart, tracked,
            () -> ReadProcessSnapshot(),
            (entry DescendantEntry) ->
                MatchesCapturedIdentity(entry) && (entry.Pid != rootPid || isRootStillBound == nil || isRootStillBound()),
            adoptionRootPid
        )
    }

    private func ReadProcessSnapshot() []ProcessSnapshotEntry {
        if OperatingSystem.IsLinux() {
            return ReadProcessSnapshotLinux()
        }
        if OperatingSystem.IsMacOS() {
            return ReadProcessSnapshotMacOS()
        }
        return Array.Empty[ProcessSnapshotEntry]()
    }

    public func FormatDarwinStartTimeToken(startSec uint64, startUsec uint64) string {
        return startSec.ToString(CultureInfo.InvariantCulture) +
            "." +
            startUsec.ToString("D6", CultureInfo.InvariantCulture)
    }

    public func TryReadProcessGroupAndStartTime(
        pid int32,
        out pgid int32,
        out isZombie bool,
        out startTimeToken string
    ) bool {
        pgid = -1
        isZombie = false
        startTimeToken = ""
        if pid <= 1 {
            return false
        }
        if OperatingSystem.IsLinux() {
            if TryReadLinuxProcStatFull(pid, out let state, out _, out pgid, out _, out startTimeToken) {
                isZombie = state == 'Z'
                return true
            }
            return false
        }
        if OperatingSystem.IsMacOS() {
            if UnixPtyNative.TryGetDarwinProcInfo(
                pid,
                out _,
                out pgid,
                out _,
                out isZombie,
                out let startSec,
                out let startUsec
            ) {
                startTimeToken = FormatDarwinStartTimeToken(startSec, startUsec)
                return true
            }
            return false
        }
        return false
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

    // A point-in-time observation only; it does not reserve the PID for signaling.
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

    private func StartedNoEarlierThan(child string, parent string) bool {
        // Linux uses integer boot ticks; Darwin uses seconds with six fractional digits.
        return Decimal.TryParse(child, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out let childTime) &&
            Decimal.TryParse(parent, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out let parentTime) &&
            childTime >= parentTime
    }

    public func CaptureVerifiedDescendants(
        rootPid int32,
        processGroupId int32,
        sessionId int32?,
        sessionStart string?,
        tracked []DescendantEntry,
        readSnapshot Func[[]ProcessSnapshotEntry],
        matchesIdentity Func[DescendantEntry, bool],
        adoptionRootPid int32 = -1
    ) []DescendantEntry {
        if rootPid <= 1 && tracked.Length == 0 {
            return Array.Empty[DescendantEntry]()
        }
        let snapshot = readSnapshot()
        let childrenByParent = Dictionary[int32, List[ProcessSnapshotEntry]]()
        let sessionMembers = Dictionary[int32, ProcessSnapshotEntry]()
        let byPid = Dictionary[int32, ProcessSnapshotEntry]()

        for proc in snapshot {
            byPid[proc.Pid] = proc
            if !childrenByParent.TryGetValue(proc.ParentPid, out let list) {
                let created = List[ProcessSnapshotEntry]()
                childrenByParent[proc.ParentPid] = created
                created.Add(proc)
            } else {
                list.Add(proc)
            }

            if rootPid > 1 && proc.Pid != rootPid && sessionStart != nil {
                let matchesPgrp = processGroupId > 1 && proc.ProcessGroupId == processGroupId
                let matchesSid = sessionId != nil && sessionId.Value > 1 && proc.SessionId == sessionId.Value
                if (matchesPgrp || matchesSid) && StartedNoEarlierThan(proc.StartTimeToken, sessionStart) {
                    sessionMembers[proc.Pid] = proc
                }
            }
        }

        let visited = HashSet[int32]()
        let _ = visited.Add(rootPid)
        let queue = Queue[DescendantEntry]()
        let descendants = List[DescendantEntry]()

        // Phase 1: walk direct parent->child links starting from rootPid.
        if byPid.TryGetValue(rootPid, out let root) {
            queue.Enqueue(DescendantEntry(rootPid, 0, root.StartTimeToken))
        }
        DrainBfsQueue(queue, childrenByParent, visited, descendants, matchesIdentity)

        // Traverse tracked roots before assigning orphan seeds depth 1. A reparented
        // ancestor retains its old depth, so its new children must sort ahead of it.
        for entry in tracked {
            if byPid.TryGetValue(entry.Pid, out let current) &&
                current.StartTimeToken == entry.StartTimeToken && visited.Add(entry.Pid) {
                queue.Enqueue(entry)
            }
        }
        DrainBfsQueue(queue, childrenByParent, visited, descendants, matchesIdentity)

        // The Linux supervisor is private to this session. Its adopted children
        // belong to the PTY even if they called setsid or changed groups.
        if byPid.TryGetValue(adoptionRootPid, out let supervisor) && visited.Add(adoptionRootPid) {
            queue.Enqueue(DescendantEntry(adoptionRootPid, 0, supervisor.StartTimeToken))
            DrainBfsQueue(queue, childrenByParent, visited, descendants, matchesIdentity)
        }

        // Seed surviving session/group members whose parent is no longer in the session
        // (e.g. reparented to PID 1 or a subreaper after root exit).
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
        DrainBfsQueue(queue, childrenByParent, visited, descendants, matchesIdentity)

        // Catch any remaining independently owned session/group members.
        for kv in sessionMembers {
            let member = kv.Value
            if visited.Add(member.Pid) {
                let seed = DescendantEntry(member.Pid, 1, member.StartTimeToken)
                descendants.Add(seed)
                queue.Enqueue(seed)
            }
        }
        DrainBfsQueue(queue, childrenByParent, visited, descendants, matchesIdentity)

        SortDeepestFirst(descendants)
        return descendants.ToArray()
    }

    private func DrainBfsQueue(
        queue Queue[DescendantEntry],
        childrenByParent Dictionary[int32, List[ProcessSnapshotEntry]],
        visited HashSet[int32],
        descendants List[DescendantEntry],
        matchesIdentity Func[DescendantEntry, bool]
    ) {
        while queue.Count > 0 {
            let current = queue.Dequeue()
            if !childrenByParent.TryGetValue(current.Pid, out let children) || !matchesIdentity(current) {
                continue
            }
            // Collection is not atomic: validate each parent around its own edges
            // before publishing any of them to the traversal or the signal list.
            let candidates = List[DescendantEntry]()
            for child in children {
                if !visited.Contains(child.Pid) && StartedNoEarlierThan(child.StartTimeToken, current.StartTimeToken) {
                    candidates.Add(DescendantEntry(child.Pid, current.Depth + 1, child.StartTimeToken))
                }
            }
            if !matchesIdentity(current) {
                continue
            }
            for next in candidates {
                if visited.Add(next.Pid) {
                    descendants.Add(next)
                    queue.Enqueue(next)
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
