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
    Session = 2,
    ParentQuery = 4
}

internal data class DarwinMembershipEvidence(Source DarwinMembershipSource, StartTimeToken string)

internal enum DarwinFirstRead {
    Group,
    OutsideGroup,
    Disappeared,
    Zombie,
    Unreadable
}

internal enum DarwinSidRead {
    Match,
    NoMatch,
    Disappeared,
    Error
}

internal enum DarwinRecheck {
    SameToken,
    DifferentToken,
    Disappeared,
    Zombie,
    Unreadable
}

internal enum DarwinPidDecision {
    Owned,
    OwnedWithSession,
    PendingFirstToken,
    PendingReplacementToken,
    PendingUnreadable,
    Resolved,
    NotMember
}

internal enum ProcessReadState {
    Present,
    Disappeared,
    Failed
}

internal enum CapturedProcessState {
    Disappeared,
    Replaced,
    Zombie,
    Unknown,
    Live
}

internal data class ProcessSnapshot(Entries []ProcessSnapshotEntry, Complete bool)

internal class DescendantTracker {
    private let captured Dictionary[(int32, string), DescendantEntry] = Dictionary[(int32, string), DescendantEntry]()
    private let active Dictionary[int32, DescendantEntry] = Dictionary[int32, DescendantEntry]()
    private let retired HashSet[(int32, string)] = HashSet[(int32, string)]()

    public prop CaptureCount int32 -> captured.Count

    public func Active() []DescendantEntry -> DeepestFirst(active.Values)
    public func History() []DescendantEntry -> DeepestFirst(captured.Values)

    public func Record(entry DescendantEntry) {
        let key = (entry.Pid, entry.StartTimeToken)
        if !captured.TryGetValue(key, out let previous) {
            captured[key] = entry
            if !retired.Contains(key) {
                ObserveIdentity(entry.Pid, entry.StartTimeToken)
                active[entry.Pid] = entry
            }
        } else if entry.Depth > previous.Depth {
            captured[key] = entry
            if IsActive(entry) {
                active[entry.Pid] = entry
            }
        }
    }

    public func IsActive(entry DescendantEntry) bool ->
        active.TryGetValue(entry.Pid, out let current) && current.StartTimeToken == entry.StartTimeToken

    public func ObserveIdentity(pid int32, token string?) {
        if active.TryGetValue(pid, out let entry) && entry.StartTimeToken != token {
            Retire(entry)
        }
    }

    public func Retire(entry DescendantEntry) {
        let _ = retired.Add((entry.Pid, entry.StartTimeToken))
        if IsActive(entry) {
            let _ = active.Remove(entry.Pid)
        }
    }

    public func RecordResolved(entry DescendantEntry) {
        Retire(entry)
        Record(entry)
    }

    private func DeepestFirst(entries IEnumerable[DescendantEntry]) []DescendantEntry ->
        entries.OrderByDescending(e -> e.Depth).ThenByDescending(e -> e.Pid).ToArray()
}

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
        linuxSessionStart string?,
        tracked []DescendantEntry,
        out complete bool,
        adoptionRootPid int32 = -1,
        isRootStillBound Func[bool]? = nil,
        darwinMembership Dictionary[int32, DarwinMembershipEvidence]? = nil,
        darwinPending Dictionary[int32, string?]? = nil,
        observeIdentity Action[int32, string?]? = nil,
        retireIdentity Action[DescendantEntry, CapturedProcessState]? = nil,
        recordResolved Action[DescendantEntry]? = nil
    ) []DescendantEntry {
        let snapshot = if OperatingSystem.IsMacOS() {
            ReadProcessSnapshotMacOS(
                rootPid, processGroupId, sessionId, tracked,
                darwinMembership ?? Dictionary[int32, DarwinMembershipEvidence](),
                darwinPending ?? Dictionary[int32, string?](), observeIdentity, retireIdentity, recordResolved
            )
        } else if OperatingSystem.IsLinux() {
            ReadProcessSnapshotLinux(observeIdentity)
        } else {
            ProcessSnapshot(Array.Empty[ProcessSnapshotEntry](), false)
        }
        var verified = true
        let descendants = CaptureVerifiedDescendants(
            rootPid, processGroupId, sessionId, tracked,
            () -> snapshot.Entries,
            (entry DescendantEntry) -> {
                let matches = VerifyCapturedIdentity(entry, retireIdentity) &&
                    (entry.Pid != rootPid || isRootStillBound == nil || isRootStillBound())
                // Losing a parent with edges invalidates this view of the subtree.
                verified = verified && matches
                return matches
            },
            adoptionRootPid, OperatingSystem.IsLinux(), linuxSessionStart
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

    private func ReadProcessSnapshotLinux(observeIdentity Action[int32, string?]?) ProcessSnapshot {
        try {
            return CollectSnapshot(
                Directory.EnumerateDirectories("/proc").Select((path string) ->
                    if int32.TryParse(Path.GetFileName(path), out let pid) { pid } else { -1 }),
                (pid int32) -> {
                    let (state, entry) = ReadSnapshotEntry(pid, out _)
                    if state == ProcessReadState.Disappeared || entry != nil {
                        observeIdentity?.Invoke(pid, entry?.StartTimeToken)
                    }
                    return (state, entry)
                }
            )
        } catch (IOException) {
            return ProcessSnapshot(Array.Empty[ProcessSnapshotEntry](), false)
        } catch (UnauthorizedAccessException) {
            return ProcessSnapshot(Array.Empty[ProcessSnapshotEntry](), false)
        }
    }

    private func ReadProcessSnapshotMacOS(
        rootPid int32, pgid int32, sid int32?, tracked []DescendantEntry,
        evidence Dictionary[int32, DarwinMembershipEvidence], unresolved Dictionary[int32, string?],
        observeIdentity Action[int32, string?]?,
        retireIdentity Action[DescendantEntry, CapturedProcessState]?,
        recordResolved Action[DescendantEntry]?
    ) ProcessSnapshot {
        let pending = HashSet[int32]()
        var complete = true
        if pgid > 1 {
            if UnixPtyNative.TryListDarwinPids(UnixPtyNative.DarwinPgrpOnly, pgid, out let members) {
                for pid in members {
                    let _ = pending.Add(pid)
                }
            } else {
                complete = false
            }
        }
        if let ownedSid = sid {
            // Darwin has no supported session filter. getsid prefilters without the
            // same-user restriction of BSD identity reads.
            if UnixPtyNative.TryListDarwinPids(UnixPtyNative.DarwinAllPids, 0, out let pids) &&
                pids.Contains(Environment.ProcessId) {
                for pid in pids {
                    if pid <= 1 {
                        continue
                    }
                    let observedSid = UnixPtyNative.DarwinGetSessionId(pid)
                    let (member, sidComplete) = ClassifyDarwinSessionPrefilter(
                        pid, ownedSid, observedSid, Marshal.GetLastPInvokeError(), ReadDarwinShortStatus
                    )
                    if member {
                        let _ = pending.Add(pid)
                    }
                    complete = complete && sidComplete
                }
            } else {
                complete = false
            }
        }
        let snapshot = ReadDarwinCandidates(
            rootPid, pgid, sid, tracked, evidence, unresolved, pending,
            (pid int32) -> {
                let (state, entry) = ReadSnapshotEntry(pid, out let zombie)
                return (state, entry, zombie)
            },
            (parent DescendantEntry) -> {
                if !VerifyCapturedIdentity(parent, retireIdentity) {
                    return (false, Array.Empty[int32]())
                }
                let ok = UnixPtyNative.TryListDarwinPids(UnixPtyNative.DarwinPpidOnly, parent.Pid, out let children)
                return (ok && VerifyCapturedIdentity(parent, retireIdentity), children)
            },
            (parent DescendantEntry) -> VerifyCapturedIdentity(parent, retireIdentity),
            observeIdentity,
            (pid int32) -> UnixPtyNative.DarwinGetSessionId(pid),
            recordResolved
        )
        return ProcessSnapshot(snapshot.Entries, complete && snapshot.Complete)
    }

    private func ReadDarwinShortStatus(pid int32) (int32, bool) {
        let error = S3PtyShimNative.DarwinShortStatus(pid, out let zombie)
        return (error, zombie != 0)
    }

    internal func ClassifyDarwinSessionPrefilter(
        pid int32, ownedSid int32, observedSid int32, sidError int32,
        readShortStatus Func[int32, (int32, bool)]
    ) (bool, bool) {
        if observedSid >= 0 {
            return (observedSid == ownedSid, true)
        }
        if sidError != UnixPtyNative.Esrch {
            return (false, false)
        }
        // getsid can lose an exiting task early. Short BSD status can check
        // even another user's zombie, but supplies no start token to retire an identity.
        let (error, zombie) = readShortStatus(pid)
        return (false, error == UnixPtyNative.Esrch || (error == 0 && zombie))
    }

    internal func DecideDarwinPid(
        first DarwinFirstRead, sid DarwinSidRead, recheck DarwinRecheck,
        independentlyOwned bool = false, reported bool = false
    ) DarwinPidDecision {
        if first == DarwinFirstRead.Disappeared || first == DarwinFirstRead.Zombie {
            return DarwinPidDecision.Resolved
        }
        if first == DarwinFirstRead.Unreadable {
            return DarwinPidDecision.PendingUnreadable
        }
        let owned = first == DarwinFirstRead.Group || independentlyOwned
        if sid == DarwinSidRead.Match {
            if recheck == DarwinRecheck.Disappeared || recheck == DarwinRecheck.Zombie {
                return DarwinPidDecision.Resolved
            }
            if recheck == DarwinRecheck.DifferentToken {
                return DarwinPidDecision.PendingReplacementToken
            }
            if recheck == DarwinRecheck.SameToken {
                return DarwinPidDecision.OwnedWithSession
            }
            return if owned { DarwinPidDecision.Owned } else { DarwinPidDecision.PendingUnreadable }
        }
        if owned {
            return DarwinPidDecision.Owned
        }
        return if reported { DarwinPidDecision.PendingFirstToken } else { DarwinPidDecision.NotMember }
    }

    internal func ReadDarwinCandidates(
        rootPid int32, pgid int32, sid int32?, tracked []DescendantEntry,
        evidence Dictionary[int32, DarwinMembershipEvidence], unresolved Dictionary[int32, string?],
        pending IEnumerable[int32],
        read Func[int32, (ProcessReadState, ProcessSnapshotEntry?, bool)],
        listChildren Func[DescendantEntry, (bool, []int32)],
        verifyParent Func[DescendantEntry, bool],
        observeIdentity Action[int32, string?]? = nil,
        readSessionId Func[int32, int32]? = nil,
        recordResolved Action[DescendantEntry]? = nil
    ) ProcessSnapshot {
        let entries = Dictionary[int32, ProcessSnapshotEntry]()
        let expanded = HashSet[(int32, string)]()
        let candidates = HashSet[int32]()
        let scopeCandidates = HashSet[int32](pending)
        let parentCandidates = Dictionary[int32, List[DescendantEntry]]()
        let queue = Queue[int32]()
        let enqueue = (pid int32) -> {
            if pid > 1 && candidates.Add(pid) {
                queue.Enqueue(pid)
            }
        }
        var complete = true
        enqueue(rootPid)
        for pid in scopeCandidates {
            enqueue(pid)
        }
        for pid in evidence.Keys {
            enqueue(pid)
        }
        for pid in unresolved.Keys {
            enqueue(pid)
        }
        for entry in tracked {
            enqueue(entry.Pid)
        }

        while queue.Count > 0 {
            let pid = queue.Dequeue()
            let _ = candidates.Remove(pid)
            let freshReport = pid != rootPid && (scopeCandidates.Contains(pid) || parentCandidates.ContainsKey(pid))
            let (state, entry, zombie) = read(pid)
            if state != ProcessReadState.Present || entry == nil || string.IsNullOrEmpty(entry.StartTimeToken) {
                let first = if state == ProcessReadState.Disappeared { DarwinFirstRead.Disappeared }
                    else { DarwinFirstRead.Unreadable }
                let decision = DecideDarwinPid(first, DarwinSidRead.NoMatch, DarwinRecheck.Unreadable)
                if decision == DarwinPidDecision.Resolved {
                    let _ = evidence.Remove(pid)
                    let _ = unresolved.Remove(pid)
                    let _ = entries.Remove(pid)
                    let _ = scopeCandidates.Remove(pid)
                    let _ = parentCandidates.Remove(pid)
                    observeIdentity?.Invoke(pid, nil)
                } else {
                    if freshReport {
                        let _ = unresolved.TryAdd(pid, nil)
                    }
                    complete = false
                }
                continue
            }
            observeIdentity?.Invoke(pid, entry.StartTimeToken)
            let hadPending = unresolved.TryGetValue(pid, out let pendingToken)
            let matchesPending = hadPending && pendingToken == entry.StartTimeToken
            if hadPending && (!matchesPending || zombie) {
                let _ = unresolved.Remove(pid)
            }
            var source = DarwinMembershipSource.None
            if evidence.TryGetValue(pid, out let previous) && previous.StartTimeToken == entry.StartTimeToken {
                source = previous.Source
            }
            let isTracked = tracked.Any(e -> e.Pid == pid && e.StartTimeToken == entry.StartTimeToken)
            // Metadata can show membership that started after the PID lists
            // were read; it corroborates ownership independently of a stale hit.
            let inGroup = pgid > 1 && entry.ProcessGroupId == pgid
            var observedSid = entry.SessionId
            var recheck = DarwinRecheck.SameToken
            var afterToken string? = nil
            var sidError = 0
            if sid != nil && !zombie && readSessionId != nil {
                observedSid = readSessionId(pid)
                sidError = if observedSid < 0 { Marshal.GetLastPInvokeError() } else { 0 }
                if pid != rootPid && observedSid == sid.Value {
                    // getsid does not carry a start token. Never attribute its SID
                    // to the first BSD row without checking the identity again.
                    let (afterState, after, afterZombie) = read(pid)
                    if afterState == ProcessReadState.Disappeared {
                        recheck = DarwinRecheck.Disappeared
                    } else if afterState == ProcessReadState.Present && after != nil && after.Pid == pid &&
                        !string.IsNullOrEmpty(after.StartTimeToken) {
                        afterToken = after.StartTimeToken
                        recheck = if afterZombie { DarwinRecheck.Zombie }
                            else if afterToken == entry.StartTimeToken { DarwinRecheck.SameToken }
                            else { DarwinRecheck.DifferentToken }
                    } else {
                        recheck = DarwinRecheck.Unreadable
                    }
                    complete = complete && recheck == DarwinRecheck.SameToken
                }
                if observedSid < 0 && (pid == rootPid || freshReport || matchesPending ||
                    source != DarwinMembershipSource.None || isTracked || inGroup) {
                    // This is missing membership evidence, not a missing identity.
                    complete = false
                }
            }
            // Darwin start tokens use wall time, so only equality establishes identity.
            if pid != rootPid && inGroup {
                source = source | DarwinMembershipSource.ProcessGroup
            }
            let queriedParent = parentCandidates.TryGetValue(pid, out let parents)
            if queriedParent {
                for parent in parents {
                    if parent.Pid == entry.ParentPid {
                        if verifyParent(parent) {
                            source = source | DarwinMembershipSource.ParentQuery
                            break
                        }
                        if !zombie {
                            complete = false
                        }
                    }
                }
            }
            let first = if zombie { DarwinFirstRead.Zombie }
                else if inGroup { DarwinFirstRead.Group } else { DarwinFirstRead.OutsideGroup }
            let sidRead = if sid == nil { DarwinSidRead.NoMatch }
                else if observedSid == sid.Value { DarwinSidRead.Match }
                else if observedSid >= 0 { DarwinSidRead.NoMatch }
                else if sidError == UnixPtyNative.Esrch { DarwinSidRead.Disappeared }
                else { DarwinSidRead.Error }
            let decision = DecideDarwinPid(first, sidRead, recheck,
                source != DarwinMembershipSource.None || isTracked || pid == rootPid,
                freshReport || matchesPending)
            if decision == DarwinPidDecision.Resolved {
                let _ = unresolved.Remove(pid)
                let _ = scopeCandidates.Remove(pid)
                let _ = parentCandidates.Remove(pid)
                if recheck == DarwinRecheck.Zombie || recheck == DarwinRecheck.Disappeared {
                    observeIdentity?.Invoke(pid, afterToken)
                }
                if pid != rootPid {
                    if (zombie && (source != DarwinMembershipSource.None || isTracked)) ||
                        (recheck == DarwinRecheck.Zombie && afterToken == entry.StartTimeToken) {
                        recordResolved?.Invoke(DescendantEntry(pid, 1, entry.StartTimeToken))
                    }
                    let _ = evidence.Remove(pid)
                    let _ = entries.Remove(pid)
                    continue
                }
            } else if decision == DarwinPidDecision.OwnedWithSession && pid != rootPid {
                source = source | DarwinMembershipSource.Session
            } else if decision == DarwinPidDecision.PendingReplacementToken {
                observeIdentity?.Invoke(pid, afterToken)
                let _ = evidence.Remove(pid)
                let _ = entries.Remove(pid)
                let _ = scopeCandidates.Add(pid)
                unresolved[pid] = afterToken
                continue
            } else if decision == DarwinPidDecision.PendingUnreadable {
                let _ = scopeCandidates.Add(pid)
                let _ = unresolved.TryAdd(pid, nil)
                let _ = evidence.Remove(pid)
                let _ = entries.Remove(pid)
                continue
            } else if decision == DarwinPidDecision.PendingFirstToken || decision == DarwinPidDecision.NotMember {
                if decision == DarwinPidDecision.PendingFirstToken {
                    unresolved[pid] = entry.StartTimeToken
                }
                let _ = evidence.Remove(pid)
                let _ = entries.Remove(pid)
                continue
            }
            let retain = pid != rootPid && source != DarwinMembershipSource.None
            if retain {
                evidence[pid] = DarwinMembershipEvidence(source, entry.StartTimeToken)
            } else {
                let _ = evidence.Remove(pid)
            }
            let known = pid == rootPid || retain || isTracked
            if !known {
                let _ = entries.Remove(pid)
                continue
            }
            let _ = unresolved.Remove(pid)
            entries[pid] = ProcessSnapshotEntry(
                pid, entry.ParentPid, entry.ProcessGroupId,
                if decision == DarwinPidDecision.OwnedWithSession { observedSid } else { -1 },
                entry.StartTimeToken, retain
            )
            // The reserved root is still present in the snapshot until reaped.
            if decision == DarwinPidDecision.Resolved {
                continue
            }
            if !expanded.Add((pid, entry.StartTimeToken)) {
                continue
            }
            let parentIdentity = DescendantEntry(pid, 0, entry.StartTimeToken)
            let (listed, children) = listChildren(parentIdentity)
            if !listed {
                // A failed post-check may mean the query used a reused parent PID.
                complete = false
                continue
            }
            for child in children {
                if child > 1 && child != rootPid {
                    if parentCandidates.TryGetValue(child, out let seenParents) {
                        seenParents.Add(parentIdentity)
                    } else {
                        let parents = List[DescendantEntry]()
                        parents.Add(parentIdentity)
                        parentCandidates[child] = parents
                    }
                    enqueue(child)
                }
            }
        }
        // CaptureVerifiedDescendants checks parent identities around each set of edges
        // and only follows a tracked PID if its original start token still matches.
        return ProcessSnapshot(entries.Values.ToArray(), complete && unresolved.Count == 0)
    }

    private func ReadSnapshotEntry(pid int32, out zombie bool) (ProcessReadState, ProcessSnapshotEntry?) {
        zombie = false
        if OperatingSystem.IsLinux() {
            let result = ReadLinuxProcStat(pid, out let state, out let parent, out let group, out let sid, out let start)
            zombie = state == 'Z' || state == 'X' || state == 'x'
            return (result, if result == ProcessReadState.Present { ProcessSnapshotEntry(pid, parent, group, sid, start) } else { nil })
        }
        let error = S3PtyShimNative.DarwinProcInfo(
            pid, out let ppid, out let pgid, out let dead, out let sec, out let usec
        )
        if error != 0 {
            return (if error == UnixPtyNative.Esrch {
                ProcessReadState.Disappeared
            } else { ProcessReadState.Failed }, nil)
        }
        zombie = dead != 0
        return (ProcessReadState.Present, ProcessSnapshotEntry(pid, ppid, pgid, -1, FormatDarwinStartTimeToken(sec, usec)))
    }

    internal func ObserveCapturedProcess(entry DescendantEntry) CapturedProcessState {
        if entry.Pid <= 1 || string.IsNullOrEmpty(entry.StartTimeToken) {
            return CapturedProcessState.Unknown
        }
        let (state, observed) = ReadSnapshotEntry(entry.Pid, out let zombie)
        return ClassifyCapturedProcess(entry, state, observed, zombie)
    }

    private func VerifyCapturedIdentity(
        entry DescendantEntry, retireIdentity Action[DescendantEntry, CapturedProcessState]?
    ) bool {
        let state = ObserveCapturedProcess(entry)
        if state == CapturedProcessState.Disappeared || state == CapturedProcessState.Replaced {
            retireIdentity?.Invoke(entry, state)
        }
        return state == CapturedProcessState.Live || state == CapturedProcessState.Zombie
    }

    internal func RetireObservedIdentity(
        entry DescendantEntry, state CapturedProcessState, tracker DescendantTracker,
        evidence Dictionary[int32, DarwinMembershipEvidence], pending Dictionary[int32, string?]
    ) {
        if state != CapturedProcessState.Disappeared && state != CapturedProcessState.Replaced {
            return
        }
        tracker.Retire(entry)
        if evidence.TryGetValue(entry.Pid, out let owned) && owned.StartTimeToken == entry.StartTimeToken {
            let _ = evidence.Remove(entry.Pid)
        }
        if state == CapturedProcessState.Disappeared ||
            (pending.TryGetValue(entry.Pid, out let token) && token == entry.StartTimeToken) {
            let _ = pending.Remove(entry.Pid)
        }
    }

    internal func ClassifyCapturedProcess(
        entry DescendantEntry,
        state ProcessReadState,
        observed ProcessSnapshotEntry?,
        zombie bool
    ) CapturedProcessState {
        if state == ProcessReadState.Disappeared {
            return CapturedProcessState.Disappeared
        }
        if state == ProcessReadState.Failed || observed == nil {
            return CapturedProcessState.Unknown
        }
        if observed.Pid != entry.Pid || observed.StartTimeToken != entry.StartTimeToken {
            return CapturedProcessState.Replaced
        }
        return if zombie { CapturedProcessState.Zombie } else { CapturedProcessState.Live }
    }

    private func LinuxStartedNoEarlierThan(child string, parent string) bool {
        return uint64.TryParse(child, NumberStyles.None, CultureInfo.InvariantCulture, out let childTicks) &&
            uint64.TryParse(parent, NumberStyles.None, CultureInfo.InvariantCulture, out let parentTicks) &&
            childTicks >= parentTicks
    }

    public func CaptureVerifiedDescendants(
        rootPid int32,
        processGroupId int32,
        sessionId int32?,
        tracked []DescendantEntry,
        readSnapshot Func[[]ProcessSnapshotEntry],
        matchesIdentity Func[DescendantEntry, bool],
        adoptionRootPid int32 = -1,
        linuxProcSnapshot bool = false,
        linuxSessionStart string? = nil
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
                // A pre-launch Linux process can briefly enter the numeric scope.
                if proc.HasMembershipEvidence || (linuxProcSnapshot && (matchesPgrp || matchesSid) &&
                    linuxSessionStart != nil && LinuxStartedNoEarlierThan(proc.StartTimeToken, linuxSessionStart)) {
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
        DrainBfsQueue(queue, childrenByParent, visited, descendants, matchesIdentity, linuxProcSnapshot)

        // Traverse tracked roots before assigning orphan seeds depth 1. A reparented
        // ancestor retains its old depth, so its new children must sort ahead of it.
        for entry in tracked {
            if byPid.TryGetValue(entry.Pid, out let current) &&
                current.StartTimeToken == entry.StartTimeToken && visited.Add(entry.Pid) {
                queue.Enqueue(entry)
            }
        }
        DrainBfsQueue(queue, childrenByParent, visited, descendants, matchesIdentity, linuxProcSnapshot)

        // The Linux supervisor is private to this session. Its adopted children
        // belong to the PTY even if they called setsid or changed groups.
        if byPid.TryGetValue(adoptionRootPid, out let supervisor) && visited.Add(adoptionRootPid) {
            queue.Enqueue(DescendantEntry(adoptionRootPid, 0, supervisor.StartTimeToken))
            DrainBfsQueue(queue, childrenByParent, visited, descendants, matchesIdentity, linuxProcSnapshot)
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
        DrainBfsQueue(queue, childrenByParent, visited, descendants, matchesIdentity, linuxProcSnapshot)

        // Catch any remaining independently owned session/group members.
        for kv in sessionMembers {
            let member = kv.Value
            if visited.Add(member.Pid) {
                let seed = DescendantEntry(member.Pid, 1, member.StartTimeToken)
                descendants.Add(seed)
                queue.Enqueue(seed)
            }
        }
        DrainBfsQueue(queue, childrenByParent, visited, descendants, matchesIdentity, linuxProcSnapshot)

        SortDeepestFirst(descendants)
        return descendants.ToArray()
    }

    private func DrainBfsQueue(
        queue Queue[DescendantEntry],
        childrenByParent Dictionary[int32, List[ProcessSnapshotEntry]],
        visited HashSet[int32],
        descendants List[DescendantEntry],
        matchesIdentity Func[DescendantEntry, bool],
        linuxProcSnapshot bool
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
                // /proc can capture the child before a parent PID is recycled, then
                // capture its replacement as the parent. Linux boot ticks veto that
                // stale edge even if the replacement passes both identity checks.
                if !visited.Contains(child.Pid) &&
                    (!linuxProcSnapshot || LinuxStartedNoEarlierThan(child.StartTimeToken, current.StartTimeToken)) {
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
