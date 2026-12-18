package Spike.S3.UnixPty

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Linq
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
    StartTimeToken string,
    HasMembershipEvidence bool = false
)

@Flags
internal enum DarwinMembershipSource {
    None = 0,
    ProcessGroup = 1,
    Session = 2
}

internal data class DarwinMembershipEvidence(Source DarwinMembershipSource, StartTimeToken string?)

internal enum ProcessReadState {
    Present,
    Disappeared,
    Failed
}

internal enum CapturedProcessState {
    Gone,
    Zombie,
    Unknown,
    Live
}

internal data class ProcessSnapshot(Entries []ProcessSnapshotEntry, Complete bool)

public shared class ProcessTreeScanner {
    // Captures descendants of rootPid ordered deepest-first (bottom-up), excluding rootPid.
    // On Linux: reads ONLY /proc/<pid>/stat (never /proc/<pid>/cmdline).
    // On macOS: use kernel membership queries before reading a candidate's start-time identity.
    public func CaptureDescendantsDeepestFirst(rootPid int32) []DescendantEntry {
        return CaptureSessionDescendantsDeepestFirst(rootPid, -1, nil, nil, Array.Empty[DescendantEntry](), out _)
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
        out complete bool,
        adoptionRootPid int32 = -1,
        isRootStillBound Func[bool]? = nil,
        darwinMembership Dictionary[int32, DarwinMembershipEvidence]? = nil
    ) []DescendantEntry {
        let snapshot = if OperatingSystem.IsMacOS() {
            ReadProcessSnapshotMacOS(
                rootPid, processGroupId, sessionId, sessionStart, tracked,
                darwinMembership ?? Dictionary[int32, DarwinMembershipEvidence]()
            )
        } else if OperatingSystem.IsLinux() {
            ReadProcessSnapshotLinux()
        } else {
            ProcessSnapshot(Array.Empty[ProcessSnapshotEntry](), false)
        }
        var verified = true
        let descendants = CaptureVerifiedDescendants(
            rootPid, processGroupId, sessionId, sessionStart, tracked,
            () -> snapshot.Entries,
            (entry DescendantEntry) -> {
                let matches = MatchesCapturedIdentity(entry) &&
                    (entry.Pid != rootPid || isRootStillBound == nil || isRootStillBound())
                // Losing a parent with edges invalidates this view of the subtree.
                verified = verified && matches
                return matches
            },
            adoptionRootPid
        )
        let expectedLinuxRoot = OperatingSystem.IsLinux() && rootPid > 1 && adoptionRootPid > 1
        complete = snapshot.Complete && verified &&
            (!expectedLinuxRoot || snapshot.Entries.Any(e -> e.Pid == rootPid))
        return descendants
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
        return ObserveCapturedProcess(entry) == CapturedProcessState.Live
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
        return ReadLinuxProcStat(pid, out state, out ppid, out pgrp, out sid, out startTime) == ProcessReadState.Present
    }

    private func ReadLinuxProcStat(
        pid int32,
        out state char,
        out ppid int32,
        out pgrp int32,
        out sid int32,
        out startTime string
    ) ProcessReadState {
        state = '?'
        ppid = -1
        pgrp = -1
        sid = -1
        startTime = ""
        let statPath = "/proc/$pid/stat"
        try {
            let content = File.ReadAllText(statPath)
            let lastParen = content.LastIndexOf(')')
            if lastParen < 0 || lastParen + 2 >= content.Length {
                return ProcessReadState.Failed
            }
            let tail = content.Substring(lastParen + 2)
            let parts = tail.Split(' ', StringSplitOptions.RemoveEmptyEntries)
            // After ') ': [0]=state(field 3), [1]=ppid(field 4), [2]=pgrp(field 5), [3]=session(field 6), ..., [19]=starttime(field 22).
            if parts.Length < 20 || parts[0].Length == 0 {
                return ProcessReadState.Failed
            }
            state = parts[0][0]
            if !int32.TryParse(parts[1], out ppid) {
                return ProcessReadState.Failed
            }
            if !int32.TryParse(parts[2], out pgrp) {
                return ProcessReadState.Failed
            }
            if !int32.TryParse(parts[3], out sid) {
                return ProcessReadState.Failed
            }
            startTime = parts[19]
            return if uint64.TryParse(startTime, out _) { ProcessReadState.Present } else { ProcessReadState.Failed }
        } catch (FileNotFoundException) {
            return ProcessReadState.Disappeared
        } catch (DirectoryNotFoundException) {
            return ProcessReadState.Disappeared
        } catch (ex IOException) {
            return ClassifyLinuxProcStatIOException(ex)
        } catch (UnauthorizedAccessException) {
            return ProcessReadState.Failed
        }
    }

    internal func ClassifyLinuxProcStatIOException(error IOException) ProcessReadState {
        // A procfs stat read can lose its task after open. .NET stores raw errno in this IOException.
        return if error.HResult == UnixPtyNative.Esrch { ProcessReadState.Disappeared } else { ProcessReadState.Failed }
    }

    internal func CollectSnapshot(
        pids IEnumerable[int32],
        read Func[int32, (ProcessReadState, ProcessSnapshotEntry?)]
    ) ProcessSnapshot {
        let entries = List[ProcessSnapshotEntry]()
        var complete = true
        try {
            for pid in pids {
                if pid <= 1 {
                    continue
                }
                let (state, entry) = read(pid)
                if let present = entry {
                    entries.Add(present)
                }
                if state == ProcessReadState.Failed || (state == ProcessReadState.Present && entry == nil) {
                    complete = false
                }
            }
        } catch (IOException) {
            complete = false
        } catch (UnauthorizedAccessException) {
            complete = false
        }
        return ProcessSnapshot(entries.ToArray(), complete)
    }

    private func ReadProcessSnapshotLinux() ProcessSnapshot {
        try {
            return CollectSnapshot(
                Directory.EnumerateDirectories("/proc").Select((path string) ->
                    if int32.TryParse(Path.GetFileName(path), out let pid) { pid } else { -1 }),
                (pid int32) -> ReadSnapshotEntry(pid, out _)
            )
        } catch (IOException) {
            return ProcessSnapshot(Array.Empty[ProcessSnapshotEntry](), false)
        } catch (UnauthorizedAccessException) {
            return ProcessSnapshot(Array.Empty[ProcessSnapshotEntry](), false)
        }
    }

    private func ReadProcessSnapshotMacOS(
        rootPid int32, pgid int32, sid int32?, sessionStart string?, tracked []DescendantEntry,
        evidence Dictionary[int32, DarwinMembershipEvidence]
    ) ProcessSnapshot {
        let observed = Dictionary[int32, DarwinMembershipSource]()
        let observe = (pid int32, source DarwinMembershipSource) -> {
            if pid > 1 && pid != rootPid {
                observed[pid] = if observed.TryGetValue(pid, out let previous) { source | previous } else { source }
            }
        }
        var complete = true
        if pgid > 1 {
            if UnixPtyNative.TryListDarwinPids(UnixPtyNative.DarwinPgrpOnly, pgid, out let members) {
                for pid in members {
                    observe(pid, DarwinMembershipSource.ProcessGroup)
                }
            } else {
                complete = false
            }
        }
        if let ownedSid = sid {
            // Darwin has no supported session filter. getsid does not require the full,
            // same-user BSD info needed for identity; only read that info for candidates.
            if UnixPtyNative.TryListDarwinPids(UnixPtyNative.DarwinAllPids, 0, out let pids) &&
                pids.Contains(Environment.ProcessId) {
                for pid in pids {
                    if pid <= 1 {
                        continue
                    }
                    let observedSid = UnixPtyNative.DarwinGetSessionId(pid)
                    if observedSid == ownedSid {
                        observe(pid, DarwinMembershipSource.Session)
                    } else if observedSid < 0 && Marshal.GetLastPInvokeError() != UnixPtyNative.Esrch {
                        complete = false
                    }
                }
            } else {
                complete = false
            }
        }
        let snapshot = ReadDarwinCandidates(
            rootPid, pgid, sid, sessionStart, tracked, observed, evidence,
            (pid int32) -> {
                let (state, entry) = ReadSnapshotEntry(pid, out let zombie, sid != nil)
                return (state, entry, zombie)
            },
            (pid int32) -> {
                let ok = UnixPtyNative.TryListDarwinPids(UnixPtyNative.DarwinPpidOnly, pid, out let children)
                return (ok, children)
            }
        )
        return ProcessSnapshot(snapshot.Entries, complete && snapshot.Complete)
    }

    internal func RememberDarwinMembership(
        evidence Dictionary[int32, DarwinMembershipEvidence], pid int32, source DarwinMembershipSource
    ) {
        let combined = if evidence.TryGetValue(pid, out let previous) { source | previous.Source } else { source }
        // A PID-only observation cannot exclude reuse since the last bound start token.
        evidence[pid] = DarwinMembershipEvidence(combined, nil)
    }

    internal func ReadDarwinCandidates(
        rootPid int32, pgid int32, sid int32?, sessionStart string?, tracked []DescendantEntry,
        observed Dictionary[int32, DarwinMembershipSource], evidence Dictionary[int32, DarwinMembershipEvidence],
        read Func[int32, (ProcessReadState, ProcessSnapshotEntry?, bool)],
        listChildren Func[int32, (bool, []int32)]
    ) ProcessSnapshot {
        let entries = Dictionary[int32, ProcessSnapshotEntry]()
        let expanded = HashSet[int32]()
        let candidates = HashSet[int32]()
        let queue = Queue[int32]()
        let enqueue = (pid int32) -> {
            if pid > 1 && candidates.Add(pid) {
                queue.Enqueue(pid)
            }
        }
        var complete = true
        enqueue(rootPid)
        for pid in observed.Keys {
            enqueue(pid)
        }
        for pid in evidence.Keys {
            enqueue(pid)
        }
        for entry in tracked {
            enqueue(entry.Pid)
        }

        while queue.Count > 0 {
            let pid = queue.Dequeue()
            let (state, entry, zombie) = read(pid)
            if state == ProcessReadState.Disappeared {
                let _ = evidence.Remove(pid)
                continue
            }
            let freshlyObserved = observed.TryGetValue(pid, out let source)
            if state != ProcessReadState.Present || entry == nil || string.IsNullOrEmpty(entry.StartTimeToken) {
                if freshlyObserved {
                    RememberDarwinMembership(evidence, pid, source)
                }
                complete = false
                continue
            }
            var combined = source
            if evidence.TryGetValue(pid, out let previous) &&
                (previous.StartTimeToken == nil || previous.StartTimeToken == entry.StartTimeToken) {
                combined = combined | previous.Source
            }
            let retain = combined != DarwinMembershipSource.None
            if retain {
                evidence[pid] = DarwinMembershipEvidence(combined, entry.StartTimeToken)
            } else {
                let _ = evidence.Remove(pid)
            }
            entries.Add(pid, ProcessSnapshotEntry(
                pid, entry.ParentPid, entry.ProcessGroupId, entry.SessionId, entry.StartTimeToken, retain
            ))
            if zombie {
                continue
            }
            let inGroupOrSession = (pgid > 1 && entry.ProcessGroupId == pgid) ||
                (sid != nil && entry.SessionId == sid.Value)
            if pid != rootPid && inGroupOrSession &&
                (sessionStart == nil || !StartedNoEarlierThan(entry.StartTimeToken, sessionStart)) {
                // Membership without a consistent start token is not safe to discard.
                complete = false
            }
            if pid != rootPid && !retain && !inGroupOrSession && !expanded.Contains(entry.ParentPid) &&
                !tracked.Any(e -> e.Pid == pid && e.StartTimeToken == entry.StartTimeToken) {
                continue
            }
            let _ = expanded.Add(pid)
            let (listed, children) = listChildren(pid)
            if listed {
                for child in children {
                    enqueue(child)
                }
            } else {
                complete = false
            }
        }
        // CaptureVerifiedDescendants checks parent identities around each set of edges
        // and only follows a tracked PID if its original start token still matches.
        return ProcessSnapshot(entries.Values.ToArray(), complete)
    }

    private func ReadSnapshotEntry(pid int32, out zombie bool, includeSession bool = false) (ProcessReadState, ProcessSnapshotEntry?) {
        zombie = false
        if OperatingSystem.IsLinux() {
            let result = ReadLinuxProcStat(pid, out let state, out let parent, out let group, out let sid, out let start)
            zombie = state == 'Z' || state == 'X' || state == 'x'
            return (result, if result == ProcessReadState.Present { ProcessSnapshotEntry(pid, parent, group, sid, start) } else { nil })
        }
        let error = S3PtyShimNative.DarwinProcInfo(
            pid, if includeSession { 1 } else { 0 }, out let ppid, out let pgid, out let sid, out let dead, out let sec, out let usec
        )
        if error != 0 {
            return (if error == UnixPtyNative.Esrch || error == UnixPtyNative.ENoEnt {
                ProcessReadState.Disappeared
            } else { ProcessReadState.Failed }, nil)
        }
        zombie = dead != 0
        return (ProcessReadState.Present, ProcessSnapshotEntry(pid, ppid, pgid, sid, FormatDarwinStartTimeToken(sec, usec)))
    }

    internal func ObserveCapturedProcess(entry DescendantEntry) CapturedProcessState {
        if entry.Pid <= 1 || string.IsNullOrEmpty(entry.StartTimeToken) {
            return CapturedProcessState.Unknown
        }
        let (state, observed) = ReadSnapshotEntry(entry.Pid, out let zombie)
        return ClassifyCapturedProcess(entry, state, observed, zombie)
    }

    internal func ClassifyCapturedProcess(
        entry DescendantEntry,
        state ProcessReadState,
        observed ProcessSnapshotEntry?,
        zombie bool
    ) CapturedProcessState {
        if state == ProcessReadState.Disappeared {
            return CapturedProcessState.Gone
        }
        if state == ProcessReadState.Failed || observed == nil {
            return CapturedProcessState.Unknown
        }
        if observed.Pid != entry.Pid || observed.StartTimeToken != entry.StartTimeToken {
            return CapturedProcessState.Gone
        }
        return if zombie { CapturedProcessState.Zombie } else { CapturedProcessState.Live }
    }

    internal func CanConfirmNoLiveDescendants(descendants []DescendantEntry) bool {
        for entry in descendants {
            let state = ObserveCapturedProcess(entry)
            if state == CapturedProcessState.Unknown || state == CapturedProcessState.Live {
                return false
            }
        }
        return true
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

            if rootPid > 1 && proc.Pid != rootPid {
                let matchesPgrp = processGroupId > 1 && proc.ProcessGroupId == processGroupId
                let matchesSid = sessionId != nil && sessionId.Value > 1 && proc.SessionId == sessionId.Value
                if proc.HasMembershipEvidence ||
                    ((matchesPgrp || matchesSid) && sessionStart != nil &&
                     StartedNoEarlierThan(proc.StartTimeToken, sessionStart)) {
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

        // Seed observed session/group members whose parent is no longer in the session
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
