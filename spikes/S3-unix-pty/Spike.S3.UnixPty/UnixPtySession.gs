package Spike.S3.UnixPty

import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Runtime.InteropServices
import System.Text
import System.Threading
import System.Threading.Tasks

public class UnixPtyOptions {
    public prop FileName string
    public prop Arguments List[string]
    public prop WorkingDirectory string
    public prop Columns uint16
    public prop Rows uint16
    public prop Environment Dictionary[string, string]
    public prop AcquireControllingTerminal bool
    public prop RaiseLinuxOomScoreAdj bool
    public prop TimeProvider TimeProvider?
    public prop OnOutputChunk Action[string]?
    public prop OnExit Action[PtyExitStatus]?
    internal prop DisableLinuxPidFd bool
    internal prop AbortBeforePidTransfer bool
    internal prop BeforeInitialTeardownSignal Action[UnixPtySession]?
    internal prop BeforeGraceLivenessCheck Action[UnixPtySession]?
    internal prop SimulateQueuedForceRequest Action?
    internal prop SimulateIncompleteScan Func[bool]?

    public init(fileName string, workingDirectory string) {
        ArgumentException.ThrowIfNullOrWhiteSpace(fileName, "fileName")
        ArgumentException.ThrowIfNullOrWhiteSpace(workingDirectory, "workingDirectory")
        FileName = fileName
        WorkingDirectory = workingDirectory
        Arguments = List[string]()
        Columns = uint16(120)
        Rows = uint16(40)
        Environment = Dictionary[string, string](StringComparer.Ordinal)
        Environment["TERM"] = "dumb"
        Environment["COLUMNS"] = "120"
        Environment["LINES"] = "40"
        AcquireControllingTerminal = true
        RaiseLinuxOomScoreAdj = true
        TimeProvider = nil
        OnOutputChunk = nil
        OnExit = nil
        DisableLinuxPidFd = false
    }
}

public data class PtyExitStatus(
    RawStatus int32,
    ExitCode int32,
    TerminatedBySignal bool,
    Signal int32
)

public enum PtyCleanupScope {
    LinuxSupervisedTree,
    DarwinReservedGroupAndObservedDescendants
}

public data class PtyTeardownResult(
    ExitStatus PtyExitStatus,
    GracefulExit bool,
    ForcedKillSent bool,
    SupervisorKillRequestQueued bool,
    CapturedDescendants []DescendantEntry,
    CleanupScope PtyCleanupScope
)

public class PtyCleanupException : InvalidOperationException {
    public prop ExitStatus PtyExitStatus
    public prop SurvivingDescendants []DescendantEntry
    public prop CapturedDescendants []DescendantEntry

    public init(
        message string,
        exitStatus PtyExitStatus,
        survivingDescendants []DescendantEntry,
        capturedDescendants []DescendantEntry
    ) : base(message) {
        ExitStatus = exitStatus
        SurvivingDescendants = survivingDescendants
        CapturedDescendants = capturedDescendants
    }
}

public data class PosixSpawnProbeResult(
    SpawnReturnCode int32,
    Output string,
    AcquiredControllingTerminal bool
)

public class UnixPtySession : IDisposable {
    private let signalLock object = Object()
    private let masterFdLock object = Object()
    private let outputLock object = Object()
    private let descendantTracker DescendantTracker = DescendantTracker()
    private let darwinMembership Dictionary[int32, DarwinMembershipEvidence] = Dictionary[int32, DarwinMembershipEvidence]()
    private let darwinPending Dictionary[int32, string?] = Dictionary[int32, string?]()
    private let signaledIdentities HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let outputWaiters List[(string, TaskCompletionSource[bool])] = List[(string, TaskCompletionSource[bool])]()
    private let outputBuffer MemoryStream = MemoryStream()
    private let timeProvider TimeProvider
    private let onOutputChunk Action[string]?
    private let onExit Action[PtyExitStatus]?
    private let rootPid int32
    private let reservedPgid int32
    private let sessionId int32?
    private let sessionStart string?
    private let useLinuxPidFd bool
    private let supervisorPid int32
    private var supervisorChannel int32
    private let beforeInitialTeardownSignal Action[UnixPtySession]?
    private let beforeGraceLivenessCheck Action[UnixPtySession]?
    private let simulateQueuedForceRequest Action?
    private let simulateIncompleteScan Func[bool]?
    private let exitTcs TaskCompletionSource[PtyExitStatus] = TaskCompletionSource[PtyExitStatus](TaskCreationOptions.RunContinuationsAsynchronously)
    private let readerStopCts CancellationTokenSource = CancellationTokenSource()
    private var masterFd int32
    private var masterFdClosing bool = false
    private var masterFdInFlight int32 = 0
    private var keepAliveSlaveFd int32
    private var rootPidFd int32
    private var rootTermSent bool = false
    private var rootExitObserved bool = false
    private var releaseRequested bool = false
    private var reaped bool = false
    private var directRootReapFailed bool = false
    private var cleanupPreviouslyConfirmed bool = false
    private var supervisorLost bool = false
    private var exitReported int32 = 0
    private var exitReportCount int32 = 0
    private var disposed int32 = 0
    private var readerTask Task
    private var reaperTask Task

    public prop ProcessId int32 -> rootPid
    public prop ProcessGroupId int32 -> reservedPgid
    public prop SlavePath string
    public prop ParentOomScoreAdj int32?
    public prop TargetChildOomScoreAdj int32?
    public prop ExitReportCount int32 -> Volatile.Read(in exitReportCount)
    public prop HasExited bool -> exitTcs.Task.IsCompletedSuccessfully

    private prop CleanupScope PtyCleanupScope -> if OperatingSystem.IsMacOS() {
        PtyCleanupScope.DarwinReservedGroupAndObservedDescendants
    } else {
        PtyCleanupScope.LinuxSupervisedTree
    }

    private init(
        pid int32,
        supervisorPid int32,
        supervisorChannel int32,
        rootPidFd int32,
        launchTime string?,
        acquireControllingTerminal bool,
        disableLinuxPidFd bool,
        slavePath string,
        masterFd int32,
        keepAliveSlaveFd int32,
        parentOomScoreAdj int32?,
        targetChildOomScoreAdj int32?,
        timeProvider TimeProvider,
        onOutputChunk Action[string]?,
        onExit Action[PtyExitStatus]?,
        beforeInitialTeardownSignal Action[UnixPtySession]?,
        beforeGraceLivenessCheck Action[UnixPtySession]?,
        simulateQueuedForceRequest Action?,
        simulateIncompleteScan Func[bool]?
    ) {
        rootPid = pid
        reservedPgid = pid
        sessionId = if acquireControllingTerminal { pid } else { nil }
        sessionStart = ProcessTreeScanner.TryReadProcessStartTimeToken(pid) ?? launchTime
        this.useLinuxPidFd = !disableLinuxPidFd && rootPidFd >= 0 && S3PtyShimNative.PidFdSendSignal(rootPidFd, 0) == 0
        this.supervisorPid = supervisorPid
        this.supervisorChannel = supervisorChannel
        this.rootPidFd = rootPidFd
        SlavePath = slavePath
        this.masterFd = masterFd
        this.keepAliveSlaveFd = keepAliveSlaveFd
        ParentOomScoreAdj = parentOomScoreAdj
        TargetChildOomScoreAdj = targetChildOomScoreAdj
        this.timeProvider = timeProvider
        this.onOutputChunk = onOutputChunk
        this.onExit = onExit
        this.beforeInitialTeardownSignal = beforeInitialTeardownSignal
        this.beforeGraceLivenessCheck = beforeGraceLivenessCheck
        this.simulateQueuedForceRequest = simulateQueuedForceRequest
        this.simulateIncompleteScan = simulateIncompleteScan

        readerTask = Task.Factory.StartNew(
            () -> PumpMasterOutputLoop(),
            CancellationToken.None,
            TaskCreationOptions.LongRunning,
            TaskScheduler.Default
        )
        reaperTask = Task.Factory.StartNew(
            () -> ReapChildLoop(),
            CancellationToken.None,
            TaskCreationOptions.LongRunning,
            TaskScheduler.Default
        )
    }

    private func TryAcquireMasterFd() int32 {
        lock masterFdLock {
            if masterFdClosing || masterFd < 0 {
                return -1
            }
            masterFdInFlight += 1
            return masterFd
        }
    }

    private func ReleaseMasterFd() {
        lock masterFdLock {
            masterFdInFlight -= 1
            if masterFdInFlight == 0 && masterFdClosing {
                Monitor.PulseAll(masterFdLock)
            }
        }
    }

    private func BeginClosingMasterFd() {
        lock masterFdLock {
            masterFdClosing = true
        }
    }

    private func CloseMasterFdSynchronized() {
        var fdToClose = -1
        lock masterFdLock {
            masterFdClosing = true
            while masterFdInFlight > 0 {
                let _ = Monitor.Wait(masterFdLock)
            }
            fdToClose = masterFd
            masterFd = -1
        }
        CloseFdDirect(fdToClose)
    }

    public func WriteToMaster(data []uint8) {
        ArgumentNullException.ThrowIfNull(data)
        if data.Length == 0 {
            return
        }
        let nativeBuf = Marshal.AllocHGlobal(data.Length)
        try {
            Marshal.Copy(data, 0, nativeBuf, data.Length)
            var offset = 0
            while offset < data.Length {
                let fd = TryAcquireMasterFd()
                if fd < 0 {
                    throw ObjectDisposedException("UnixPtySession")
                }
                try {
                    let written = UnixPtyNative.Write(fd, nativeBuf + offset, nuint(data.Length - offset))
                    if written > nint(0) {
                        offset += int32(written)
                        continue
                    }
                    if written < nint(0) {
                        let err = Marshal.GetLastPInvokeError()
                        if err == UnixPtyNative.EIntr {
                            continue
                        }
                        if err == UnixPtyNative.GetEAgain() {
                            var pfd = default(UnixPollFd)
                            pfd.Fd = fd
                            pfd.Events = UnixPtyNative.PollOut
                            let rc = UnixPtyNative.Poll(ref pfd, nuint(1), 50)
                            if rc == 0 || (rc > 0 && (int32(pfd.Revents) & int32(UnixPtyNative.PollOut)) != 0) {
                                continue
                            }
                            if rc < 0 && Marshal.GetLastPInvokeError() == UnixPtyNative.EIntr {
                                continue
                            }
                            throw IOException("PTY master $fd is no longer writable.")
                        }
                        throw IOException("write(masterFd=$fd) failed with errno $err.")
                    }
                    throw IOException("write(masterFd=$fd) returned 0 bytes.")
                } finally {
                    ReleaseMasterFd()
                }
            }
        } finally {
            Marshal.FreeHGlobal(nativeBuf)
        }
    }

    public func GetCapturedOutputUtf8() string {
        lock outputLock {
            return Encoding.UTF8.GetString(outputBuffer.ToArray())
        }
    }

    public async func WaitForOutputAsync(substring string, timeout TimeSpan) Task[string] {
        ArgumentException.ThrowIfNullOrEmpty(substring, "substring")
        var waiter TaskCompletionSource[bool]? = nil
        lock outputLock {
            let current = Encoding.UTF8.GetString(outputBuffer.ToArray())
            if current.Contains(substring, StringComparison.Ordinal) {
                return current
            }
            let tcs = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
            outputWaiters.Add((substring, tcs))
            waiter = tcs
        }

        let target = waiter!!
        let completed = await Task.WhenAny(target.Task, Task.Delay(timeout))
        if !Object.ReferenceEquals(completed, target.Task) {
            lock outputLock {
                for i in 0 ... outputWaiters.Count {
                    if Object.ReferenceEquals(outputWaiters[i].Item2, target) {
                        outputWaiters.RemoveAt(i)
                        break
                    }
                }
            }
            let snapshot = GetCapturedOutputUtf8()
            throw TimeoutException("Timed out waiting for PTY output containing '$substring'. Captured:\n$snapshot")
        }
        return GetCapturedOutputUtf8()
    }

    public func WaitForExitAsync() Task[PtyExitStatus] -> exitTcs.Task

    public async func WaitForExitAsync(cancellationToken CancellationToken) Task[PtyExitStatus] {
        return await exitTcs.Task.WaitAsync(cancellationToken)
    }

    public async func ReadAllOutputAsync() Task[string] {
        let _ = await exitTcs.Task
        await readerTask
        return GetCapturedOutputUtf8()
    }

    public async func TeardownAsync(gracePeriod TimeSpan) Task[PtyTeardownResult] {
        if gracePeriod < TimeSpan.Zero {
            throw ArgumentOutOfRangeException("gracePeriod", "Grace period must be non-negative.")
        }

        let initialDescendants = RefreshTrackedDescendants(out _)
        beforeInitialTeardownSignal?.Invoke(this)

        if useLinuxPidFd {
            SignalTermByIdentity(initialDescendants)
        } else {
            SignalInitialReservedTerm()
        }

        let graceElapsedTcs = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        using let graceTimer = timeProvider.CreateTimer(
            (_) -> { let _ = graceElapsedTcs.TrySetResult(true) },
            nil,
            gracePeriod,
            Timeout.InfiniteTimeSpan
        )

        let graceful = await WaitForRootAndDescendantsTerminatedAsync(graceElapsedTcs.Task)
        if let captured = graceful {
            let status = await exitTcs.Task
            WaitForProcessesGoneBestEffort()
            return PtyTeardownResult(status, true, false, false, captured, CleanupScope)
        }

        let exitWithinBudget = exitTcs.Task.WaitAsync(TimeSpan.FromSeconds(2), timeProvider)
        if !graceElapsedTcs.Task.IsCompleted {
            let _ = await exitWithinBudget
            throw BuildReservationLossException()
        }
        let snapshotAfterGrace = RefreshTrackedDescendants(out _)
        let force = !HasExited || HasAnyLiveMatchingDescendant(snapshotAfterGrace)
        var queued = false
        var sent = false
        if force {
            if let simulate = simulateQueuedForceRequest {
                queued = true
                simulate()
            } else {
                let dispatch = KillOwnedProcesses(snapshotAfterGrace)
                queued = dispatch.Item1
                sent = dispatch.Item2
            }
        }
        var exitStatus PtyExitStatus
        try {
            exitStatus = await exitWithinBudget
        } catch (ex TimeoutException) {
            let dispatch = if sent { "a signal was accepted" } else if queued {
                "the supervisor request was queued, but delivery was not confirmed"
            } else { "no signal delivery was confirmed" }
            throw TimeoutException("PTY root $rootPid did not report exit before the forced cleanup deadline ($dispatch).", ex)
        }
        let finalDescendants = FinishCleanup(
            false, out let forcedAfterExit, out let sentAfterExit, out let queuedAfterExit,
            out let surviving, out let cleanupConfirmed
        )
        lock signalLock {
            if supervisorLost {
                throw BuildReservationLossException()
            }
        }
        if !cleanupConfirmed {
            throw BuildCleanupException(exitStatus, surviving, finalDescendants)
        }

        WaitForProcessesGoneBestEffort()

        return PtyTeardownResult(
            exitStatus,
            !force && !forcedAfterExit,
            sent || sentAfterExit,
            queued || queuedAfterExit,
            finalDescendants,
            CleanupScope
        )
    }

    private func BuildReservationLossException() IOException {
        return IOException("Linux PTY supervisor $supervisorPid ended the reservation for root $rootPid unexpectedly after reporting its exit status.")
    }

    private async func WaitForRootAndDescendantsTerminatedAsync(graceElapsedTask Task[bool]) Task[([]DescendantEntry)?] {
        if !exitTcs.Task.IsCompleted && !graceElapsedTask.IsCompleted {
            let _ = await Task.WhenAny(exitTcs.Task, Task.Delay(20), graceElapsedTask)
        }
        while !graceElapsedTask.IsCompleted && !exitTcs.Task.IsFaulted {
            let current = RefreshTrackedDescendants(out let scanComplete, out let captureCount)
            lock signalLock {
                if supervisorLost {
                    return nil
                }
            }
            if useLinuxPidFd {
                SignalTermByIdentity(current)
            }

            if HasExited {
                beforeGraceLivenessCheck?.Invoke(this)
                if scanComplete && CanConfirmNoLiveDescendants(current) {
                    lock signalLock {
                        // A former survivor may have handed off work since the snapshot.
                        // Stay in the TERM loop if the confirmation finds a live child.
                        let confirmed = RefreshTrackedDescendants(out let confirmationComplete, out let confirmedCount)
                        if confirmationComplete && confirmedCount == captureCount &&
                            CanConfirmNoLiveDescendants(confirmed) &&
                            CanConfirmReservedGroupEmptyLocked() {
                            ReleaseRootReservation()
                            let history = descendantTracker.History()
                            if directRootReapFailed {
                                throw BuildCleanupException(exitTcs.Task.Result, Array.Empty[DescendantEntry](), history)
                            }
                            if !supervisorLost {
                                cleanupPreviouslyConfirmed = true
                                return history
                            }
                            return nil
                        }
                    }
                }
            }
            if !HasExited {
                let _ = await Task.WhenAny(exitTcs.Task, Task.Delay(20), graceElapsedTask)
            } else {
                let _ = await Task.WhenAny(Task.Delay(20), graceElapsedTask)
            }
        }
        return nil
    }

    private func SignalTermByIdentity(descendants []DescendantEntry) {
        lock signalLock {
            for entry in descendants {
                SignalTermOnceLocked(entry)
            }
            if !reaped && !supervisorLost && !rootExitObserved && !rootTermSent && rootPidFd >= 0 {
                rootTermSent = S3PtyShimNative.PidFdSendSignal(rootPidFd, UnixPtyNative.SigTerm) == 0
            }
        }
    }

    private func SignalTermOnceLocked(entry DescendantEntry) {
        let key = DescendantIdentityKey(entry)
        if descendantTracker.IsActive(entry) && !signaledIdentities.Contains(key) &&
            TrySignalIdentityLinux(entry, UnixPtyNative.SigTerm) {
            let _ = signaledIdentities.Add(key)
        }
    }

    private func DescendantIdentityKey(entry DescendantEntry) string -> "${entry.Pid}:${entry.StartTimeToken}"

    private func RefreshTrackedDescendants(out complete bool) []DescendantEntry {
        return RefreshTrackedDescendants(out complete, out _)
    }

    private func RefreshTrackedDescendants(out complete bool, out captureCount int32) []DescendantEntry {
        // After supervisor loss only pidfd-verified root ancestry and previously tracked
        // identities are safe; the numeric PGID, SID and supervisor PID are no longer reserved.
        lock signalLock {
            let reserved = HasReservationLocked()
            if reaped {
                complete = cleanupPreviouslyConfirmed
                captureCount = descendantTracker.CaptureCount
                return descendantTracker.Active()
            }
            let hasBoundRootIdentity = supervisorLost && rootPidFd >= 0
            let captured = ProcessTreeScanner.CaptureSessionDescendantsDeepestFirst(
                if reserved || hasBoundRootIdentity { rootPid } else { -1 },
                if reserved { reservedPgid } else { -1 },
                if reserved { sessionId } else { nil },
                sessionStart,
                descendantTracker.Active(),
                out let scanComplete,
                if reserved { supervisorPid } else { -1 },
                if hasBoundRootIdentity { () -> PollRootPidFd(0, out _) == 0 } else { nil },
                darwinMembership,
                darwinPending,
                (pid int32, token string?) -> descendantTracker.ObserveIdentity(pid, token),
                (entry DescendantEntry) -> RetireDescendantLocked(entry)
            )
            if reserved && !HasReservationLocked() {
                // Discard observations made while ownership could have changed.
                complete = false
                captureCount = descendantTracker.CaptureCount
                return descendantTracker.Active()
            }
            for entry in captured {
                if entry.Pid <= 1 || entry.Pid == ProcessId || string.IsNullOrEmpty(entry.StartTimeToken) {
                    continue
                }
                descendantTracker.Record(entry)
            }
            complete = reserved && scanComplete && !(simulateIncompleteScan?.Invoke() ?? false)
            captureCount = descendantTracker.CaptureCount
            return descendantTracker.Active()
        }
    }

    private func RetireDescendantLocked(entry DescendantEntry) {
        if entry.Pid == rootPid {
            return
        }
        descendantTracker.Retire(entry)
        if darwinMembership.TryGetValue(entry.Pid, out let evidence) && evidence.StartTimeToken == entry.StartTimeToken {
            let _ = darwinMembership.Remove(entry.Pid)
        }
    }

    private func ObserveActiveDescendant(entry DescendantEntry) CapturedProcessState {
        lock signalLock {
            if !descendantTracker.IsActive(entry) {
                return CapturedProcessState.Gone
            }
            let state = ProcessTreeScanner.ObserveCapturedProcess(entry)
            if state == CapturedProcessState.Gone {
                RetireDescendantLocked(entry)
            }
            return state
        }
    }

    private func HasAnyLiveMatchingDescendant(descendants []DescendantEntry) bool {
        for entry in descendants {
            if ObserveActiveDescendant(entry) == CapturedProcessState.Live {
                return true
            }
        }
        return false
    }

    private func GetLiveMatchingDescendants(descendants []DescendantEntry, out allObserved bool) []DescendantEntry {
        allObserved = true
        let live = List[DescendantEntry]()
        for entry in descendants {
            let state = ObserveActiveDescendant(entry)
            if state == CapturedProcessState.Live {
                live.Add(entry)
            } else if state == CapturedProcessState.Unknown {
                allObserved = false
            }
        }
        return live.ToArray()
    }

    private func CanConfirmNoLiveDescendants(descendants []DescendantEntry) bool {
        let live = GetLiveMatchingDescendants(descendants, out let allObserved)
        return allObserved && live.Length == 0
    }

    internal func TrySignalIdentityLinux(entry DescendantEntry, sig int32) bool {
        if !useLinuxPidFd || entry.Pid <= 1 {
            return false
        }
        // Bind the handle before checking identity. If the process exits after the
        // stat read, signaling the handle cannot reach a replacement with that PID.
        let pidfd = S3PtyShimNative.PidFdOpen(entry.Pid)
        if pidfd < 0 {
            return false
        }
        try {
            let state = ProcessTreeScanner.ObserveCapturedProcess(entry)
            if state == CapturedProcessState.Gone {
                lock signalLock {
                    if descendantTracker.IsActive(entry) {
                        RetireDescendantLocked(entry)
                    }
                }
            }
            if state != CapturedProcessState.Live {
                return false
            }
            return S3PtyShimNative.PidFdSendSignal(pidfd, sig) == 0
        } finally {
            CloseFdDirect(pidfd)
        }
    }

    private func HasReservationLocked() bool {
        if reaped || supervisorLost {
            return false
        }
        if supervisorPid > 1 {
            var pfd = default(UnixPollFd)
            pfd.Fd = supervisorChannel
            // POLLHUP/POLLERR are reported even without requesting POLLIN;
            // a complete status message alone is not loss of the reservation.
            for {
                let rc = UnixPtyNative.Poll(ref pfd, nuint(1), 0)
                if rc == 0 {
                    return true
                }
                if rc < 0 && Marshal.GetLastPInvokeError() == UnixPtyNative.EIntr {
                    continue
                }
                supervisorLost = true
                Monitor.PulseAll(signalLock)
                return false
            }
        }
        return true
    }

    private func SignalReservedLocked(sig int32, includeRoot bool) bool {
        if !HasReservationLocked() || reservedPgid <= 1 {
            return false
        }
        if supervisorPid > 1 {
            // Checking the socket alone cannot protect a subsequent host kill
            // if the supervisor dies between those two calls.
            return S3PtyShimNative.SignalReserved(supervisorChannel, sig, if includeRoot { 1 } else { 0 }) == 0
        }
        // A live root may leave the group before delivery; forced cleanup must target its reserved PID.
        let signalRoot = includeRoot && !rootExitObserved && (sig == UnixPtyNative.SigKill ||
            (ProcessTreeScanner.TryReadProcessGroupAndStartTime(rootPid, out let pgid, out let isZombie, out _) &&
             !isZombie && pgid != reservedPgid))
        let sent = UnixPtyNative.Kill(-reservedPgid, sig) == 0
        if signalRoot {
            return (UnixPtyNative.Kill(rootPid, sig) == 0) || sent
        }
        return sent
    }

    private func SignalInitialReservedTerm() {
        lock signalLock {
            if rootTermSent {
                return
            }
            // Group delivery cannot be attributed to individual identities. Do not retry it.
            rootTermSent = true
            let _ = SignalReservedLocked(UnixPtyNative.SigTerm, true)
        }
    }

    private func KillOwnedProcesses(descendants []DescendantEntry) (bool, bool) {
        var groupRequest = false
        var sent = false
        lock signalLock {
            groupRequest = SignalReservedLocked(UnixPtyNative.SigKill, !useLinuxPidFd)
            sent = groupRequest && supervisorPid <= 1
            if rootPidFd >= 0 && (useLinuxPidFd || supervisorLost) {
                sent = (S3PtyShimNative.PidFdSendSignal(rootPidFd, UnixPtyNative.SigKill) == 0) || sent
            }
            if useLinuxPidFd {
                for entry in descendants {
                    if descendantTracker.IsActive(entry) {
                        sent = TrySignalIdentityLinux(entry, UnixPtyNative.SigKill) || sent
                    }
                }
            }
            return (groupRequest && supervisorPid > 1, sent)
        }
    }

    private func FinishCleanup(
        releaseReservationOnSurviving bool,
        out forcedAfterExit bool,
        out sentAfterExit bool,
        out queuedAfterExit bool,
        out surviving []DescendantEntry,
        out cleanupConfirmed bool
    ) []DescendantEntry {
        lock signalLock {
            forcedAfterExit = false
            sentAfterExit = false
            queuedAfterExit = false
            var confirmed = cleanupPreviouslyConfirmed
            let deadline = Stopwatch.StartNew()
            var scanComplete = false
            var captureCount = 0
            var descendants = RefreshTrackedDescendants(out scanComplete, out captureCount)
            while !reaped && (!supervisorLost || useLinuxPidFd) && deadline.ElapsedMilliseconds < 2000L {
                let pending = HasAnyLiveMatchingDescendant(descendants) || !CanConfirmReservedGroupEmptyLocked()
                if pending {
                    forcedAfterExit = true
                    let (queued, sent) = KillOwnedProcesses(descendants)
                    queuedAfterExit = queuedAfterExit || queued
                    sentAfterExit = sentAfterExit || sent
                }
                // A survivor can fork and exit during a scan. Confirm the tracked
                // set stopped growing after all known processes stopped running.
                let refreshed = RefreshTrackedDescendants(out let confirmationComplete, out let confirmedCount)
                let settled = !pending && scanComplete && confirmationComplete &&
                    confirmedCount == captureCount &&
                    CanConfirmNoLiveDescendants(refreshed) && CanConfirmReservedGroupEmptyLocked()
                descendants = refreshed
                scanComplete = confirmationComplete
                captureCount = confirmedCount
                if settled {
                    confirmed = true
                    break
                }
                Thread.Sleep(10)
            }
            surviving = GetLiveMatchingDescendants(descendants, out let allObserved)
            cleanupConfirmed = confirmed && allObserved && surviving.Length == 0
            if cleanupConfirmed || releaseReservationOnSurviving {
                ReleaseRootReservation()
                cleanupConfirmed = cleanupConfirmed && !directRootReapFailed
                cleanupPreviouslyConfirmed = cleanupConfirmed && !supervisorLost
            }
            return descendantTracker.History()
        }
    }

    private func CanConfirmReservedGroupEmptyLocked() bool {
        if !OperatingSystem.IsMacOS() || reaped {
            return true
        }
        // Check membership independently of PID metadata. A signal-zero probe cannot
        // distinguish the reserved root and depends on signal permissions.
        if !rootExitObserved || !HasReservationLocked() || reservedPgid <= 1 {
            return false
        }
        if !UnixPtyNative.TryListDarwinPids(UnixPtyNative.DarwinPgrpOnly, reservedPgid, out let members) {
            return false
        }
        var empty = true
        for pid in members {
            if pid > 1 && pid != rootPid {
                if !darwinMembership.ContainsKey(pid) {
                    let _ = darwinPending.TryAdd(pid, nil)
                }
                empty = false
            }
        }
        return empty && darwinPending.Count == 0
    }

    private func BuildCleanupException(
        exitStatus PtyExitStatus,
        surviving []DescendantEntry,
        captured []DescendantEntry
    ) PtyCleanupException {
        if directRootReapFailed {
            return PtyCleanupException("PTY teardown could not reap the reserved root.", exitStatus, surviving, captured)
        }
        if surviving.Length == 0 {
            return PtyCleanupException(
                "PTY teardown could not confirm descendant cleanup before the deadline.",
                exitStatus,
                surviving,
                captured
            )
        }
        let items = List[string](surviving.Length)
        for entry in surviving {
            items.Add("pid=${entry.Pid} (start=${entry.StartTimeToken})")
        }
        let details = string.Join(", ", items)
        return PtyCleanupException(
            "PTY teardown left ${surviving.Length} owned descendant(s) running after cleanup deadline: $details.",
            exitStatus,
            surviving,
            captured
        )
    }

    private func WaitForProcessesGoneBestEffort() {
        let deadline = Stopwatch.StartNew()
        while deadline.ElapsedMilliseconds < 2000L {
            var anyPresent = if sessionStart != nil {
                ProcessTreeScanner.TryReadProcessStartTimeToken(ProcessId) == sessionStart
            } else {
                ProcessTreeScanner.IsProcessPresent(ProcessId)
            }
            if !anyPresent {
                lock signalLock {
                    for entry in descendantTracker.Active() {
                        let state = ObserveActiveDescendant(entry)
                        if state == CapturedProcessState.Live || state == CapturedProcessState.Zombie {
                            anyPresent = true
                            break
                        }
                    }
                }
            }
            if !anyPresent {
                return
            }
            Thread.Sleep(10)
        }
    }

    private func ReapChildLoop() {
        try {
            var rawStatus = 0
            let haveStatus = if supervisorPid > 1 {
                let readError = S3PtyShimNative.ReadSupervisedStatus(supervisorChannel, out rawStatus)
                if readError != 0 {
                    HandleSupervisorLoss()
                    return
                }
                true
            } else {
                ObserveDirectChildExit(out rawStatus)
            }
            lock signalLock {
                rootExitObserved = haveStatus
                // Publishing exit status does not establish that the group is empty.
                if !haveStatus {
                    // A failed observation is not an exit status or signaling authority.
                    reaped = true
                } else if releaseRequested {
                    if supervisorPid > 1 {
                        ReleaseSupervisorLocked()
                    } else {
                        let _ = ReapDirectChildLocked(out _)
                    }
                }
            }

            // Descendants may still hold the slave open after the root exits.
            CloseFdAtomic(ref keepAliveSlaveFd)

            if !haveStatus {
                let _ = exitTcs.TrySetException(IOException("Could not observe the exit status of PTY root $rootPid."))
                return
            }

            ReportExitOnce(DecodeWaitStatus(rawStatus))
            if supervisorPid > 1 {
                lock signalLock {
                    while HasReservationLocked() {
                        let _ = Monitor.Wait(signalLock, 20)
                    }
                }
            }
        } finally {
            if supervisorPid > 1 {
                lock signalLock {
                    if !reaped {
                        supervisorLost = true
                    }
                    CloseFdAtomic(ref supervisorChannel)
                }
                let _ = WaitForChild(supervisorPid, out _)
            }
        }
    }

    private func HandleSupervisorLoss() {
        var rootStopped = false
        lock signalLock {
            supervisorLost = true
            let _ = KillOwnedProcesses(RefreshTrackedDescendants(out _))
            if rootPidFd >= 0 {
                let rc = PollRootPidFd(2000, out let revents)
                let exitEvents = int32(UnixPtyNative.PollIn) | int32(UnixPtyNative.PollHup)
                rootStopped = rc > 0 && (int32(revents) & exitEvents) != 0
            }
        }
        CloseFdAtomic(ref keepAliveSlaveFd)
        let detail = if rootStopped { "The emergency pidfd confirmed root termination." } else {
            "Emergency cleanup could not confirm root termination."
        }
        let _ = exitTcs.TrySetException(IOException(
            "Linux PTY supervisor $supervisorPid closed the channel without a complete exit status for root $rootPid. $detail"
        ))
    }

    private func PollRootPidFd(timeoutMs int32, out revents int16) int32 {
        var pfd = default(UnixPollFd)
        pfd.Fd = rootPidFd
        pfd.Events = UnixPtyNative.PollIn
        let timer = Stopwatch.StartNew()
        var remaining = timeoutMs
        for {
            let rc = UnixPtyNative.Poll(ref pfd, nuint(1), remaining)
            revents = pfd.Revents
            if rc >= 0 || remaining == 0 || Marshal.GetLastPInvokeError() != UnixPtyNative.EIntr {
                return rc
            }
            remaining = int32(Math.Max(0L, int64(timeoutMs) - timer.ElapsedMilliseconds))
        }
    }

    private func ObserveDirectChildExit(out rawStatus int32) bool {
        rawStatus = 0
        let sigInfoBuf = AllocZeroed(256)
        try {
            let waitIdFlags = UnixPtyNative.WExited | UnixPtyNative.GetWNoWait()
            for {
                if UnixPtyNative.WaitId(UnixPtyNative.PPid, uint32(ProcessId), sigInfoBuf, waitIdFlags) == 0 {
                    return S3PtyShimNative.WaitStatus(sigInfoBuf, ProcessId, out rawStatus) == 0
                }
                if Marshal.GetLastPInvokeError() != UnixPtyNative.EIntr {
                    return false
                }
            }
        } finally {
            Marshal.FreeHGlobal(sigInfoBuf)
        }
    }

    private func ReleaseSupervisorLocked() {
        if HasReservationLocked() {
            reaped = true
            CloseFdAtomic(ref supervisorChannel)
            Monitor.PulseAll(signalLock)
        }
    }

    private func ReapDirectChildLocked(out rawStatus int32) bool {
        reaped = true
        let waited = WaitForChild(ProcessId, out rawStatus)
        directRootReapFailed = !waited
        return waited
    }

    private func WaitForChild(pid int32, out rawStatus int32) bool {
        for {
            let rc = UnixPtyNative.WaitPid(pid, out rawStatus, 0)
            if rc < 0 && Marshal.GetLastPInvokeError() == UnixPtyNative.EIntr {
                continue
            }
            return rc == pid
        }
    }

    private func ReleaseRootReservation() {
        lock signalLock {
            releaseRequested = true
            if rootExitObserved && !reaped {
                if supervisorPid > 1 {
                    ReleaseSupervisorLocked()
                } else {
                    let _ = ReapDirectChildLocked(out _)
                }
            }
        }
    }

    private func ReportExitOnce(status PtyExitStatus) {
        if Interlocked.CompareExchange(ref exitReported, 1, 0) != 0 {
            return
        }
        let _ = Interlocked.Increment(ref exitReportCount)
        let _ = exitTcs.TrySetResult(status)
        if let callback = onExit {
            // A blocked user callback must not delay reaping the Linux supervisor.
            let _ = ThreadPool.QueueUserWorkItem((_ object?) -> {
                try {
                    callback(status)
                } catch (Exception) { }
            })
        }
    }

    private func PumpMasterOutputLoop() {
        let chunkSize = 4096
        let nativeBuf = Marshal.AllocHGlobal(chunkSize)
        let managedBuf = [chunkSize]uint8
        let utf8Decoder = UTF8Encoding(false, false).GetDecoder()
        let charBuf = [chunkSize * 2]char
        let eAgain = UnixPtyNative.GetEAgain()

        try {
            for {
                if readerStopCts.IsCancellationRequested {
                    break
                }
                let fd = TryAcquireMasterFd()
                if fd < 0 {
                    break
                }

                var readCount = 0
                var reachedEof = false
                var sleepAfterHup = false
                try {
                    var pfd = default(UnixPollFd)
                    pfd.Fd = fd
                    pfd.Events = UnixPtyNative.PollIn
                    pfd.Revents = int16(0)

                    let pollRc = UnixPtyNative.Poll(ref pfd, nuint(1), 50)
                    if pollRc < 0 {
                        let err = Marshal.GetLastPInvokeError()
                        if err == UnixPtyNative.EIntr {
                            continue
                        }
                        throw IOException("poll(masterFd=$fd) failed with errno $err.")
                    }
                    if readerStopCts.IsCancellationRequested {
                        reachedEof = true
                    } else {
                        // Probe even after a timeout: Darwin may not report POLLHUP on slave close.
                        // Nonblocking reads distinguish an idle slave (EAGAIN) from EOF.
                        let n = UnixPtyNative.Read(fd, nativeBuf, nuint(chunkSize))
                        if n > nint(0) {
                            readCount = int32(n)
                            Marshal.Copy(nativeBuf, managedBuf, 0, readCount)
                        } else if n == nint(0) {
                            reachedEof = true
                        } else {
                            let err = Marshal.GetLastPInvokeError()
                            if err == UnixPtyNative.EIntr {
                                continue
                            }
                            if err == eAgain {
                                if (int32(pfd.Revents) & int32(UnixPtyNative.PollHup)) != 0 {
                                    sleepAfterHup = true
                                }
                            } else if err == UnixPtyNative.EIo {
                                reachedEof = true
                            } else {
                                throw IOException("read(masterFd=$fd) failed with errno $err.")
                            }
                        }
                    }
                } finally {
                    ReleaseMasterFd()
                }

                if reachedEof {
                    break
                }
                if readCount > 0 {
                    let charsDecoded = utf8Decoder.GetChars(managedBuf, 0, readCount, charBuf, 0, false)
                    let chunkText = if charsDecoded > 0 { String(charBuf, 0, charsDecoded) } else { "" }
                    AppendOutputBytes(managedBuf, readCount, chunkText)
                    continue
                }
                if sleepAfterHup {
                    Thread.Sleep(10)
                }
            }
        } finally {
            // Flush any trailing partial UTF-8 state on EOF.
            let flushedChars = utf8Decoder.GetChars(Array.Empty[uint8](), 0, 0, charBuf, 0, true)
            if flushedChars > 0 {
                if let cb = onOutputChunk {
                    try {
                        cb(String(charBuf, 0, flushedChars))
                    } catch (Exception) { }
                }
            }
            Marshal.FreeHGlobal(nativeBuf)
            CompletePendingOutputWaiters()
        }
    }

    private func AppendOutputBytes(bytes []uint8, count int32, decodedChunk string) {
        var satisfied List[TaskCompletionSource[bool]]? = nil

        lock outputLock {
            outputBuffer.Write(bytes, 0, count)
            if outputWaiters.Count > 0 {
                let fullText = Encoding.UTF8.GetString(outputBuffer.ToArray())
                var i = outputWaiters.Count - 1
                while i >= 0 {
                    if fullText.Contains(outputWaiters[i].Item1, StringComparison.Ordinal) {
                        if satisfied == nil {
                            satisfied = List[TaskCompletionSource[bool]]()
                        }
                        satisfied.Add(outputWaiters[i].Item2)
                        outputWaiters.RemoveAt(i)
                    }
                    i -= 1
                }
            }
        }

        if let waiters = satisfied {
            for w in waiters {
                let _ = w.TrySetResult(true)
            }
        }

        if decodedChunk.Length > 0 {
            if let cb = onOutputChunk {
                try {
                    cb(decodedChunk)
                } catch (Exception) { }
            }
        }
    }

    private func CompletePendingOutputWaiters() {
        var remaining List[TaskCompletionSource[bool]]? = nil
        lock outputLock {
            if outputWaiters.Count > 0 {
                let fullText = Encoding.UTF8.GetString(outputBuffer.ToArray())
                remaining = List[TaskCompletionSource[bool]]()
                for item in outputWaiters {
                    if fullText.Contains(item.Item1, StringComparison.Ordinal) {
                        remaining.Add(item.Item2)
                    }
                }
                outputWaiters.Clear()
            }
        }
        if let waiters = remaining {
            for w in waiters {
                let _ = w.TrySetResult(true)
            }
        }
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }

        let _ = KillOwnedProcesses(RefreshTrackedDescendants(out _))
        if !HasExited {
            try {
                let _ = exitTcs.Task.Wait(2000)
            } catch (Exception) { }
        }

        let descendants = FinishCleanup(true, out _, out _, out _, out let liveSurvivors, out _)
        if liveSurvivors.Length == 0 && descendants.Length > 0 {
            WaitForProcessesGoneBestEffort()
        }

        try {
            readerStopCts.Cancel()
        } catch (ObjectDisposedException) { }

        BeginClosingMasterFd()
        CloseFdAtomic(ref keepAliveSlaveFd)

        try {
            let _ = readerTask.Wait(2000)
        } catch (Exception) { }
        CloseMasterFdSynchronized()
        try {
            let _ = reaperTask.Wait(2000)
        } catch (Exception) { }
        lock signalLock {
            CloseFdAtomic(ref rootPidFd)
        }
        try {
            readerStopCts.Dispose()
        } catch (Exception) { }
        try {
            outputBuffer.Dispose()
        } catch (Exception) { }
    }

    shared {
        public prop IsSupported bool -> OperatingSystem.IsLinux() || OperatingSystem.IsMacOS()

        internal func LinuxPidFdAvailable() bool {
            if !OperatingSystem.IsLinux() {
                return false
            }
            let fd = S3PtyShimNative.PidFdOpen(Environment.ProcessId)
            if fd < 0 {
                return false
            }
            try {
                return S3PtyShimNative.PidFdSendSignal(fd, 0) == 0
            } finally {
                CloseFdDirect(fd)
            }
        }

        public func ReadLinuxOomScoreAdj(pid int32?) int32 {
            if !OperatingSystem.IsLinux() {
                throw PlatformNotSupportedException("oom_score_adj is only available on Linux.")
            }
            let path = if pid != nil { "/proc/${pid.Value}/oom_score_adj" } else { "/proc/self/oom_score_adj" }
            let text = File.ReadAllText(path).Trim()
            return int32.Parse(text)
        }

        public func Start(options UnixPtyOptions) UnixPtySession {
            ArgumentNullException.ThrowIfNull(options)
            if !IsSupported {
                throw PlatformNotSupportedException("UnixPtySession is supported only on Linux and macOS.")
            }
            if !Directory.Exists(options.WorkingDirectory) {
                throw DirectoryNotFoundException("Working directory does not exist: '${options.WorkingDirectory}'.")
            }

            let openFlags = UnixPtyNative.OReadWrite | UnixPtyNative.GetONoCtty() | UnixPtyNative.GetOCloExec()
            var masterFd = UnixPtyNative.PosixOpenPt(openFlags)
            if masterFd < 0 {
                let err = Marshal.GetLastPInvokeError()
                throw InvalidOperationException("posix_openpt failed with errno $err.")
            }

            var keepAliveSlaveFd = -1
            let allocatedUtf8 = List[nint]()
            var execBuf = IntPtr.Zero
            var cwdBuf = IntPtr.Zero
            var slaveBuf = IntPtr.Zero
            var argvPtrs = IntPtr.Zero
            var envpPtrs = IntPtr.Zero

            try {
                let masterFdFlags = UnixPtyNative.GetFdFlags(masterFd)
                if masterFdFlags < 0 || (masterFdFlags & UnixPtyNative.FdCloExec) == 0 {
                    let err = Marshal.GetLastPInvokeError()
                    throw InvalidOperationException("posix_openpt did not set FD_CLOEXEC (flags=$masterFdFlags, errno=$err).")
                }
                if UnixPtyNative.GrantPt(masterFd) != 0 {
                    let err = Marshal.GetLastPInvokeError()
                    throw InvalidOperationException("grantpt($masterFd) failed with errno $err.")
                }
                if UnixPtyNative.UnlockPt(masterFd) != 0 {
                    let err = Marshal.GetLastPInvokeError()
                    throw InvalidOperationException("unlockpt($masterFd) failed with errno $err.")
                }

                let slavePath = UnixPtyNative.GetSlavePath(masterFd)

                // Darwin rejects window-size ioctls until the slave has been opened.
                keepAliveSlaveFd = UnixPtyNative.OpenPath(slavePath, openFlags)
                if keepAliveSlaveFd < 0 {
                    let err = Marshal.GetLastPInvokeError()
                    throw InvalidOperationException("open('$slavePath', O_RDWR|O_NOCTTY|O_CLOEXEC) failed with errno $err.")
                }
                let slaveFdFlags = UnixPtyNative.GetFdFlags(keepAliveSlaveFd)
                if slaveFdFlags < 0 || (slaveFdFlags & UnixPtyNative.FdCloExec) == 0 {
                    let err = Marshal.GetLastPInvokeError()
                    throw InvalidOperationException("open('$slavePath') did not set FD_CLOEXEC (flags=$slaveFdFlags, errno=$err).")
                }

                var ws = default(UnixWinSize)
                ws.Rows = options.Rows
                ws.Cols = options.Columns
                ws.XPixel = uint16(0)
                ws.YPixel = uint16(0)
                if UnixPtyNative.IoctlWinSize(masterFd, UnixPtyNative.GetTiocSWinsz(), ref ws) != 0 {
                    let err = Marshal.GetLastPInvokeError()
                    throw InvalidOperationException("ioctl(TIOCSWINSZ ${options.Columns}x${options.Rows}) failed with errno $err.")
                }

                var parentOom int32? = nil
                var targetChildOom int32? = nil
                var applyOom = false
                if OperatingSystem.IsLinux() && options.RaiseLinuxOomScoreAdj {
                    let currentOom = ReadLinuxOomScoreAdj(nil)
                    let raised = Math.Min(1000, currentOom + 100)
                    parentOom = currentOom
                    targetChildOom = raised
                    applyOom = true
                }

                let argvList = List[string]()
                argvList.Add(options.FileName)
                for arg in options.Arguments {
                    argvList.Add(arg)
                }

                let envList = List[string]()
                for kv in options.Environment {
                    envList.Add("${kv.Key}=${kv.Value}")
                }

                execBuf = Marshal.StringToCoTaskMemUTF8(options.FileName)
                cwdBuf = Marshal.StringToCoTaskMemUTF8(options.WorkingDirectory)
                slaveBuf = Marshal.StringToCoTaskMemUTF8(slavePath)
                argvPtrs = AllocNativeStringArray(argvList, allocatedUtf8)
                envpPtrs = AllocNativeStringArray(envList, allocatedUtf8)

                // Darwin's libproc can omit an already exited root. Capture a
                // lower bound in the same wall-clock domain before fork.
                let launchTime = if OperatingSystem.IsMacOS() {
                    ProcessTreeScanner.FormatDarwinStartTimeToken(uint64(DateTimeOffset.UtcNow.ToUnixTimeSeconds()), uint64(0))
                } else { nil }
                let spawnRc = UnixPtyNative.SpawnInPty(
                    execBuf,
                    argvPtrs,
                    envpPtrs,
                    cwdBuf,
                    slaveBuf,
                    masterFd,
                    keepAliveSlaveFd,
                    options.AcquireControllingTerminal,
                    targetChildOom ?? 0,
                    applyOom,
                    options.AbortBeforePidTransfer,
                    out let childPid,
                    out let supervisorPid,
                    out let supervisorChannel,
                    out let rootPidFd
                )
                if spawnRc != 0 {
                    throw InvalidOperationException("s3_pty_spawn('${options.FileName}') failed with errno $spawnRc.")
                }

                let handedMaster = masterFd
                let handedSlave = keepAliveSlaveFd
                masterFd = -1
                keepAliveSlaveFd = -1

                return UnixPtySession(
                    childPid,
                    supervisorPid,
                    supervisorChannel,
                    rootPidFd,
                    launchTime,
                    options.AcquireControllingTerminal,
                    options.DisableLinuxPidFd,
                    slavePath,
                    handedMaster,
                    handedSlave,
                    parentOom,
                    targetChildOom,
                    options.TimeProvider ?? TimeProvider.System,
                    options.OnOutputChunk,
                    options.OnExit,
                    options.BeforeInitialTeardownSignal,
                    options.BeforeGraceLivenessCheck,
                    options.SimulateQueuedForceRequest,
                    options.SimulateIncompleteScan
                )
            } catch (Exception) {
                CloseFdDirect(keepAliveSlaveFd)
                CloseFdDirect(masterFd)
                rethrow
            } finally {
                if argvPtrs != IntPtr.Zero {
                    Marshal.FreeHGlobal(argvPtrs)
                }
                if envpPtrs != IntPtr.Zero {
                    Marshal.FreeHGlobal(envpPtrs)
                }
                for ptr in allocatedUtf8 {
                    if ptr != IntPtr.Zero {
                        Marshal.FreeCoTaskMem(ptr)
                    }
                }
                if execBuf != IntPtr.Zero {
                    Marshal.FreeCoTaskMem(execBuf)
                }
                if cwdBuf != IntPtr.Zero {
                    Marshal.FreeCoTaskMem(cwdBuf)
                }
                if slaveBuf != IntPtr.Zero {
                    Marshal.FreeCoTaskMem(slaveBuf)
                }
            }
        }

        private func DrainProbeOutput(masterFd int32, buf nint, managed []uint8, output StringBuilder) {
            for {
                let n = UnixPtyNative.Read(masterFd, buf, nuint(managed.Length))
                if n < nint(0) && Marshal.GetLastPInvokeError() == UnixPtyNative.EIntr {
                    continue
                }
                if n <= nint(0) {
                    break
                }
                Marshal.Copy(buf, managed, 0, int32(n))
                let _ = output.Append(Encoding.UTF8.GetString(managed, 0, int32(n)))
            }
        }

        // Empirical diagnostic probe for pure posix_spawn(POSIX_SPAWN_SETSID + addopen(slave))
        // without the C exec shim, to document per-OS/libc controlling-terminal behavior in VERDICT.md.
        public func ProbePosixSpawnSetsidControllingTerminal() PosixSpawnProbeResult {
            if !IsSupported {
                throw PlatformNotSupportedException("ProbePosixSpawnSetsidControllingTerminal is Unix-only.")
            }

            let openFlags = UnixPtyNative.OReadWrite | UnixPtyNative.GetONoCtty() | UnixPtyNative.GetOCloExec()
            let masterFd = UnixPtyNative.PosixOpenPt(openFlags)
            if masterFd < 0 {
                return PosixSpawnProbeResult(Marshal.GetLastPInvokeError(), "", false)
            }

            var actionsBuf = IntPtr.Zero
            var actionsInit = false
            var attrBuf = IntPtr.Zero
            var attrInit = false
            var shBuf = IntPtr.Zero
            var slaveBuf = IntPtr.Zero
            var argvPtrs = IntPtr.Zero
            var envpPtrs = IntPtr.Zero
            let allocatedUtf8 = List[nint]()
            var keepAliveSlaveFd = -1
            var readBuf = IntPtr.Zero

            try {
                let nonblockingErr = S3PtyShimNative.SetNonBlocking(masterFd)
                if nonblockingErr != 0 {
                    return PosixSpawnProbeResult(nonblockingErr, "NONBLOCK_ERRNO=$nonblockingErr", false)
                }
                let _ = UnixPtyNative.GrantPt(masterFd)
                let _ = UnixPtyNative.UnlockPt(masterFd)
                let slavePath = UnixPtyNative.GetSlavePath(masterFd)
                keepAliveSlaveFd = UnixPtyNative.OpenPath(slavePath, openFlags)

                actionsBuf = AllocZeroed(512)
                let rc1 = UnixPtyNative.FileActionsInit(actionsBuf)
                if rc1 != 0 {
                    return PosixSpawnProbeResult(rc1, "", false)
                }
                actionsInit = true

                attrBuf = AllocZeroed(512)
                let rc2 = UnixPtyNative.SpawnAttrInit(attrBuf)
                if rc2 != 0 {
                    return PosixSpawnProbeResult(rc2, "", false)
                }
                attrInit = true

                let flags = if OperatingSystem.IsMacOS() {
                    int16(int32(UnixPtyNative.DarwinPosixSpawnSetSid) | int32(UnixPtyNative.DarwinPosixSpawnCloExecDefault))
                } else {
                    UnixPtyNative.LinuxPosixSpawnSetSid
                }
                let rc3 = UnixPtyNative.SpawnAttrSetFlags(attrBuf, flags)
                if rc3 != 0 {
                    return PosixSpawnProbeResult(rc3, "", false)
                }

                slaveBuf = Marshal.StringToCoTaskMemUTF8(slavePath)
                let rc4 = UnixPtyNative.FileActionsAddOpen(actionsBuf, 0, slaveBuf, UnixPtyNative.OReadWrite, 0U)
                if rc4 != 0 {
                    return PosixSpawnProbeResult(rc4, "", false)
                }
                let _ = UnixPtyNative.FileActionsAddDup2(actionsBuf, 0, 1)
                let _ = UnixPtyNative.FileActionsAddDup2(actionsBuf, 0, 2)

                shBuf = Marshal.StringToCoTaskMemUTF8("/bin/sh")
                // Opening /dev/tty can block on Darwin. Ask ps about the probe's
                // controlling terminal, not whether its redirected stdin is a tty.
                let script = if OperatingSystem.IsMacOS() {
                    "case \"$(/bin/ps -p $$ -o tty=)\" in *ttys*) echo CTTY=YES;; *) echo CTTY=NO;; esac"
                } else {
                    "if (exec < /dev/tty) 2>/dev/null; then echo CTTY=YES; else echo CTTY=NO; fi"
                }
                let argvList = List[string]{
                    "/bin/sh",
                    "-c",
                    script
                }
                let envList = List[string]{"TERM=dumb", "COLUMNS=120", "LINES=40"}
                argvPtrs = AllocNativeStringArray(argvList, allocatedUtf8)
                envpPtrs = AllocNativeStringArray(envList, allocatedUtf8)

                let sb = StringBuilder()
                let managed = [1024]uint8
                readBuf = Marshal.AllocHGlobal(managed.Length)
                let spawnRc = UnixPtyNative.PosixSpawn(out let pid, shBuf, actionsBuf, attrBuf, argvPtrs, envpPtrs)
                if spawnRc != 0 {
                    return PosixSpawnProbeResult(spawnRc, "SPAWN_ERRNO=$spawnRc", false)
                }

                var rawStatus = 0
                var probeNote = ""
                let sw = Stopwatch.StartNew()
                var exited = false
                while sw.ElapsedMilliseconds < 2500L {
                    // XNU waits for queued terminal output to drain during session-leader
                    // exit, before waitpid can report the child as terminated.
                    DrainProbeOutput(masterFd, readBuf, managed, sb)
                    let wp = UnixPtyNative.WaitPid(pid, out rawStatus, UnixPtyNative.WNoHang | UnixPtyNative.WUntraced)
                    if wp == pid {
                        if (rawStatus & 0xFF) == 0x7F {
                            let stopSig = (rawStatus >> 8) & 0xFF
                            probeNote = "STOPPED_SIG=$stopSig"
                            let _ = UnixPtyNative.Kill(-pid, UnixPtyNative.SigKill)
                            let _ = UnixPtyNative.Kill(pid, UnixPtyNative.SigKill)
                            for {
                                let reap = UnixPtyNative.WaitPid(pid, out rawStatus, 0)
                                if reap == pid || (reap < 0 && Marshal.GetLastPInvokeError() != UnixPtyNative.EIntr) {
                                    break
                                }
                            }
                        }
                        exited = true
                        break
                    }
                    if wp < 0 {
                        let err = Marshal.GetLastPInvokeError()
                        if err == UnixPtyNative.EIntr {
                            continue
                        }
                        probeNote = "WAITPID_ERRNO=$err"
                        exited = true
                        break
                    }
                    Thread.Sleep(20)
                }

                if !exited {
                    probeNote = "TIMED_OUT_2500MS"
                    let _ = UnixPtyNative.Kill(-pid, UnixPtyNative.SigKill)
                    let _ = UnixPtyNative.Kill(pid, UnixPtyNative.SigKill)
                    for {
                        let reap = UnixPtyNative.WaitPid(pid, out rawStatus, 0)
                        if reap == pid || (reap < 0 && Marshal.GetLastPInvokeError() != UnixPtyNative.EIntr) {
                            break
                        }
                    }
                }

                DrainProbeOutput(masterFd, readBuf, managed, sb)
                let rawOut = sb.ToString().Replace("\r\n", "\n").Trim()
                let output = if probeNote.Length > 0 {
                    if rawOut.Length > 0 { "$probeNote|$rawOut" } else { probeNote }
                } else {
                    rawOut
                }
                return PosixSpawnProbeResult(0, output, rawOut.Contains("CTTY=YES", StringComparison.Ordinal))
            } finally {
                CloseFdDirect(keepAliveSlaveFd)
                CloseFdDirect(masterFd)
                if readBuf != IntPtr.Zero {
                    Marshal.FreeHGlobal(readBuf)
                }
                if actionsInit {
                    let _ = UnixPtyNative.FileActionsDestroy(actionsBuf)
                }
                if attrInit {
                    let _ = UnixPtyNative.SpawnAttrDestroy(attrBuf)
                }
                if actionsBuf != IntPtr.Zero {
                    Marshal.FreeHGlobal(actionsBuf)
                }
                if attrBuf != IntPtr.Zero {
                    Marshal.FreeHGlobal(attrBuf)
                }
                if argvPtrs != IntPtr.Zero {
                    Marshal.FreeHGlobal(argvPtrs)
                }
                if envpPtrs != IntPtr.Zero {
                    Marshal.FreeHGlobal(envpPtrs)
                }
                for ptr in allocatedUtf8 {
                    if ptr != IntPtr.Zero {
                        Marshal.FreeCoTaskMem(ptr)
                    }
                }
                if shBuf != IntPtr.Zero {
                    Marshal.FreeCoTaskMem(shBuf)
                }
                if slaveBuf != IntPtr.Zero {
                    Marshal.FreeCoTaskMem(slaveBuf)
                }
            }
        }

        public func DecodeWaitStatus(rawStatus int32) PtyExitStatus {
            let termSig = rawStatus & 0x7F
            if termSig == 0 {
                let code = (rawStatus >> 8) & 0xFF
                return PtyExitStatus(rawStatus, code, false, 0)
            }
            if termSig != 0x7F {
                return PtyExitStatus(rawStatus, 128 + termSig, true, termSig)
            }
            return PtyExitStatus(rawStatus, -1, false, 0)
        }

        private func CloseFdAtomic(ref fd int32) {
            let current = Interlocked.Exchange(ref fd, -1)
            CloseFdDirect(current)
        }

        private func CloseFdDirect(fd int32) {
            if fd >= 0 {
                try {
                    let _ = UnixPtyNative.Close(fd)
                } catch (Exception) { }
            }
        }

        private func AllocZeroed(byteCount int32) nint {
            let ptr = Marshal.AllocHGlobal(byteCount)
            for i in 0 ... byteCount {
                Marshal.WriteByte(ptr, i, uint8(0))
            }
            return ptr
        }

        private func AllocNativeStringArray(values List[string], tracker List[nint]) nint {
            let table = Marshal.AllocHGlobal((values.Count + 1) * IntPtr.Size)
            for i in 0 ... values.Count {
                let strPtr = Marshal.StringToCoTaskMemUTF8(values[i])
                tracker.Add(strPtr)
                Marshal.WriteIntPtr(table, i * IntPtr.Size, strPtr)
            }
            Marshal.WriteIntPtr(table, values.Count * IntPtr.Size, IntPtr.Zero)
            return table
        }
    }
}
