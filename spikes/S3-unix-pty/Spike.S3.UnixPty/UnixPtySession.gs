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
    }
}

public data class PtyExitStatus(
    RawStatus int32,
    ExitCode int32,
    TerminatedBySignal bool,
    Signal int32
)

public data class PtyTeardownResult(
    ExitStatus PtyExitStatus,
    GracefulExit bool,
    ForcedKillSent bool,
    CapturedDescendants []DescendantEntry
)

public data class PosixSpawnProbeResult(
    SpawnReturnCode int32,
    Output string,
    AcquiredControllingTerminal bool
)

internal shared class LinuxSubreaperLease {
    private let gate object = Object()
    private var activeCount int32 = 0

    internal func Acquire() IDisposable {
        if !OperatingSystem.IsLinux() {
            return NoopDisposable()
        }
        lock gate {
            if activeCount == 0 {
                let _ = UnixPtyNative.TrySetLinuxChildSubreaper(true)
            }
            activeCount += 1
        }
        return Lease()
    }

    internal func Release() {
        lock gate {
            if activeCount > 0 {
                activeCount -= 1
                if activeCount == 0 {
                    let _ = UnixPtyNative.TrySetLinuxChildSubreaper(false)
                }
            }
        }
    }

    private class NoopDisposable : IDisposable {
        public func Dispose() { }
    }

    private class Lease : IDisposable {
        private var disposed int32 = 0

        public func Dispose() {
            if Interlocked.Exchange(ref disposed, 1) == 0 {
                LinuxSubreaperLease.Release()
            }
        }
    }
}

public class UnixPtySession : IDisposable {
    private let signalLock object = Object()
    private let outputLock object = Object()
    private let outputWaiters List[(string, TaskCompletionSource[bool])] = List[(string, TaskCompletionSource[bool])]()
    private let outputBuffer MemoryStream = MemoryStream()
    private let timeProvider TimeProvider
    private let onOutputChunk Action[string]?
    private let onExit Action[PtyExitStatus]?
    private let exitTcs TaskCompletionSource[PtyExitStatus] = TaskCompletionSource[PtyExitStatus](TaskCreationOptions.RunContinuationsAsynchronously)
    private let readerStopCts CancellationTokenSource = CancellationTokenSource()
    private var masterFd int32
    private var keepAliveSlaveFd int32
    private var reaped bool = false
    private var exitReported int32 = 0
    private var exitReportCount int32 = 0
    private var disposed int32 = 0
    private var readerTask Task
    private var reaperTask Task

    public prop ProcessId int32
    public prop ProcessGroupId int32
    public prop SlavePath string
    public prop ParentOomScoreAdj int32?
    public prop TargetChildOomScoreAdj int32?
    public prop ExitReportCount int32 -> Volatile.Read(in exitReportCount)
    public prop HasExited bool -> exitTcs.Task.IsCompleted

    private init(
        pid int32,
        slavePath string,
        masterFd int32,
        keepAliveSlaveFd int32,
        parentOomScoreAdj int32?,
        targetChildOomScoreAdj int32?,
        timeProvider TimeProvider,
        onOutputChunk Action[string]?,
        onExit Action[PtyExitStatus]?
    ) {
        ProcessId = pid
        ProcessGroupId = pid
        SlavePath = slavePath
        this.masterFd = masterFd
        this.keepAliveSlaveFd = keepAliveSlaveFd
        ParentOomScoreAdj = parentOomScoreAdj
        TargetChildOomScoreAdj = targetChildOomScoreAdj
        this.timeProvider = timeProvider
        this.onOutputChunk = onOutputChunk
        this.onExit = onExit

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

    public func WriteToMaster(data []uint8) {
        ArgumentNullException.ThrowIfNull(data)
        if data.Length == 0 {
            return
        }
        let fd = Volatile.Read(in masterFd)
        if fd < 0 {
            throw ObjectDisposedException("UnixPtySession")
        }
        let nativeBuf = Marshal.AllocHGlobal(data.Length)
        try {
            Marshal.Copy(data, 0, nativeBuf, data.Length)
            var offset = 0
            while offset < data.Length {
                if Volatile.Read(in disposed) != 0 {
                    throw ObjectDisposedException("UnixPtySession")
                }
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

        using let _ = LinuxSubreaperLease.Acquire()

        // Capture initial descendant tree (with immutable start-time identities) while root is alive.
        let initialDescendants = CaptureRootDescendants()
        let mergedDescendants = Dictionary[int32, DescendantEntry]()
        for d in initialDescendants {
            mergedDescendants[d.Pid] = d
        }

        // Graceful phase: SIGTERM to identity-verified descendants deepest-first, then process group and root last.
        SignalDescendantsDeepestFirst(initialDescendants, UnixPtyNative.SigTerm)
        SignalGroupAndRootIfAlive(UnixPtyNative.SigTerm)

        let graceElapsedTcs = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        using let graceTimer = timeProvider.CreateTimer(
            (_) -> { let _ = graceElapsedTcs.TrySetResult(true) },
            nil,
            gracePeriod,
            Timeout.InfiniteTimeSpan
        )

        let allTerminatedTask = WaitForRootAndDescendantsTerminatedAsync(initialDescendants, graceElapsedTcs.Task)
        let _ = await Task.WhenAny(allTerminatedTask, graceElapsedTcs.Task)
        var forcedKillSent = false

        let rootStillAlive = !exitTcs.Task.IsCompleted
        let anyDescendantStillAlive = HasAnyLiveMatchingDescendant(initialDescendants)

        if rootStillAlive || anyDescendantStillAlive {
            if rootStillAlive {
                // Re-capture descendants while root is still alive so late children are included too.
                let latestDescendants = CaptureRootDescendants()
                MergeDescendants(mergedDescendants, latestDescendants, 0)
            }

            // Also capture any sub-descendants of surviving captured descendants (in case root already exited).
            let snapshotBeforeSubScan = BuildDeepestFirstList(mergedDescendants)
            for entry in snapshotBeforeSubScan {
                if ProcessTreeScanner.IsMatchingProcessLive(entry) {
                    let subDescendants = ProcessTreeScanner.CaptureDescendantsDeepestFirst(entry.Pid)
                    MergeDescendants(mergedDescendants, subDescendants, entry.Depth)
                }
            }

            let orderedAll = BuildDeepestFirstList(mergedDescendants)
            forcedKillSent = true

            // Forced phase: signal identity-verified descendants deepest-first, then process group and root last.
            SignalDescendantsDeepestFirst(orderedAll, UnixPtyNative.SigKill)
            SignalGroupAndRootIfAlive(UnixPtyNative.SigKill)
        }

        let exitStatus = await exitTcs.Task
        let finalDescendants = BuildDeepestFirstList(mergedDescendants)

        // On Linux under PR_SET_CHILD_SUBREAPER, reap any killed descendants reparented to us so
        // zero zombies remain even inside containers where PID 1 does not reap orphans.
        if OperatingSystem.IsLinux() {
            ReapReparentedDescendantsLinux(finalDescendants)
        }

        WaitForProcessesGoneBestEffort(finalDescendants)

        return PtyTeardownResult(
            exitStatus,
            !forcedKillSent,
            forcedKillSent,
            finalDescendants
        )
    }

    private async func WaitForRootAndDescendantsTerminatedAsync(
        descendants []DescendantEntry,
        graceElapsedTask Task[bool]
    ) Task {
        let rootWait = await Task.WhenAny(exitTcs.Task, graceElapsedTask)
        if !Object.ReferenceEquals(rootWait, exitTcs.Task) {
            return
        }
        while !graceElapsedTask.IsCompleted && HasAnyLiveMatchingDescendant(descendants) {
            let _ = await Task.WhenAny(Task.Delay(20), graceElapsedTask)
        }
    }

    private func MergeDescendants(
        target Dictionary[int32, DescendantEntry],
        incoming []DescendantEntry,
        depthOffset int32
    ) {
        for d in incoming {
            let adjusted = DescendantEntry(d.Pid, d.Depth + depthOffset, d.StartTimeToken)
            if !target.TryGetValue(adjusted.Pid, out let existing) {
                target[adjusted.Pid] = adjusted
            } else if existing.StartTimeToken == adjusted.StartTimeToken && adjusted.Depth > existing.Depth {
                target[adjusted.Pid] = adjusted
            }
        }
    }

    private func HasAnyLiveMatchingDescendant(descendants []DescendantEntry) bool {
        for entry in descendants {
            if entry.Pid > 1 && entry.Pid != ProcessId && ProcessTreeScanner.IsMatchingProcessLive(entry) {
                return true
            }
        }
        return false
    }

    private func BuildDeepestFirstList(entries Dictionary[int32, DescendantEntry]) []DescendantEntry {
        let list = List[DescendantEntry](entries.Count)
        for kv in entries {
            list.Add(kv.Value)
        }
        list.Sort((a DescendantEntry, b DescendantEntry) -> {
            let cmp = b.Depth.CompareTo(a.Depth)
            if cmp != 0 {
                return cmp
            }
            return b.Pid.CompareTo(a.Pid)
        })
        return list.ToArray()
    }

    private func SignalDescendantsDeepestFirst(descendants []DescendantEntry, sig int32) {
        for entry in descendants {
            if entry.Pid > 1 && entry.Pid != ProcessId && ProcessTreeScanner.MatchesCapturedIdentity(entry) {
                let _ = UnixPtyNative.Kill(entry.Pid, sig)
            }
        }
    }

    private func CaptureRootDescendants() []DescendantEntry {
        // Keep waitpid from releasing the root PID for reuse during the entire scan.
        lock signalLock {
            if !reaped {
                return ProcessTreeScanner.CaptureDescendantsDeepestFirst(ProcessId)
            }
            return Array.Empty[DescendantEntry]()
        }
    }

    private func SignalGroupAndRootIfAlive(sig int32) {
        lock signalLock {
            if reaped {
                return
            }
            let _ = UnixPtyNative.Kill(-ProcessGroupId, sig)
            let _ = UnixPtyNative.Kill(ProcessId, sig)
        }
    }

    private func ReapReparentedDescendantsLinux(descendants []DescendantEntry) {
        let deadline = Stopwatch.StartNew()
        let remaining = List[DescendantEntry]()
        for entry in descendants {
            if entry.Pid > 1 && entry.Pid != ProcessId {
                remaining.Add(entry)
            }
        }

        while remaining.Count > 0 && deadline.ElapsedMilliseconds < 2000L {
            let nextRemaining = List[DescendantEntry]()
            for entry in remaining {
                if !ProcessTreeScanner.MatchesCapturedIdentity(entry) {
                    continue
                }
                var st = 0
                let rc = UnixPtyNative.WaitPid(entry.Pid, out st, UnixPtyNative.WNoHang)
                if rc == entry.Pid {
                    continue
                }
                if rc < 0 {
                    let err = Marshal.GetLastPInvokeError()
                    if err == UnixPtyNative.EChild && !ProcessTreeScanner.MatchesCapturedIdentity(entry) {
                        continue
                    }
                }
                nextRemaining.Add(entry)
            }
            remaining.Clear()
            remaining.AddRange(nextRemaining)
            if remaining.Count > 0 {
                Thread.Sleep(10)
            }
        }
    }

    private func WaitForProcessesGoneBestEffort(descendants []DescendantEntry) {
        let deadline = Stopwatch.StartNew()
        while deadline.ElapsedMilliseconds < 2000L {
            var anyPresent = ProcessTreeScanner.IsProcessPresent(ProcessId)
            if !anyPresent {
                for entry in descendants {
                    if ProcessTreeScanner.MatchesCapturedIdentity(entry) {
                        anyPresent = true
                        break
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
        let sigInfoBuf = AllocZeroed(256)
        try {
            let waitIdFlags = UnixPtyNative.WExited | UnixPtyNative.GetWNoWait()
            for {
                let res = UnixPtyNative.WaitId(UnixPtyNative.PPid, uint32(ProcessId), sigInfoBuf, waitIdFlags)
                if res == 0 {
                    break
                }
                let err = Marshal.GetLastPInvokeError()
                if err == UnixPtyNative.EIntr {
                    continue
                }
                break
            }

            var rawStatus = 0
            var reapedPid = -1
            lock signalLock {
                if !reaped {
                    reaped = true
                    for {
                        reapedPid = UnixPtyNative.WaitPid(ProcessId, out rawStatus, 0)
                        if reapedPid == ProcessId {
                            break
                        }
                        if reapedPid < 0 {
                            let err = Marshal.GetLastPInvokeError()
                            if err == UnixPtyNative.EIntr {
                                continue
                            }
                        }
                        break
                    }
                }
            }

            // Descendants may still hold the slave open after the root exits.
            CloseFdAtomic(ref keepAliveSlaveFd)

            let status = if reapedPid == ProcessId {
                DecodeWaitStatus(rawStatus)
            } else {
                PtyExitStatus(rawStatus, -1, false, 0)
            }

            ReportExitOnce(status)
        } finally {
            Marshal.FreeHGlobal(sigInfoBuf)
        }
    }

    private func ReportExitOnce(status PtyExitStatus) {
        if Interlocked.CompareExchange(ref exitReported, 1, 0) != 0 {
            return
        }
        let _ = Interlocked.Increment(ref exitReportCount)
        try {
            onExit?.Invoke(status)
        } catch (Exception) { }
        let _ = exitTcs.TrySetResult(status)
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
                let fd = Volatile.Read(in masterFd)
                if fd < 0 {
                    break
                }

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
                    break
                }
                // Probe even after a timeout: Darwin may not report POLLHUP on slave close.
                // Nonblocking reads distinguish an idle slave (EAGAIN) from EOF.
                let n = UnixPtyNative.Read(fd, nativeBuf, nuint(chunkSize))
                if n > nint(0) {
                    let count = int32(n)
                    Marshal.Copy(nativeBuf, managedBuf, 0, count)
                    let charsDecoded = utf8Decoder.GetChars(managedBuf, 0, count, charBuf, 0, false)
                    let chunkText = if charsDecoded > 0 { String(charBuf, 0, charsDecoded) } else { "" }
                    AppendOutputBytes(managedBuf, count, chunkText)
                    continue
                }
                if n == nint(0) {
                    break
                }
                let err = Marshal.GetLastPInvokeError()
                if err == UnixPtyNative.EIntr {
                    continue
                }
                if err == eAgain {
                    if (int32(pfd.Revents) & int32(UnixPtyNative.PollHup)) != 0 {
                        Thread.Sleep(10)
                    }
                    continue
                }
                if err == UnixPtyNative.EIo {
                    break
                }
                throw IOException("read(masterFd=$fd) failed with errno $err.")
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

        if !HasExited {
            SignalGroupAndRootIfAlive(UnixPtyNative.SigKill)
            try {
                let _ = exitTcs.Task.Wait(2000)
            } catch (Exception) { }
        }

        try {
            readerStopCts.Cancel()
        } catch (ObjectDisposedException) { }

        CloseFdAtomic(ref keepAliveSlaveFd)

        try {
            let _ = readerTask.Wait(2000)
        } catch (Exception) { }
        CloseFdAtomic(ref masterFd)
        try {
            let _ = reaperTask.Wait(2000)
        } catch (Exception) { }

        try {
            readerStopCts.Dispose()
        } catch (Exception) { }
        try {
            outputBuffer.Dispose()
        } catch (Exception) { }
    }

    shared {
        public prop IsSupported bool -> OperatingSystem.IsLinux() || OperatingSystem.IsMacOS()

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

            let openFlags = UnixPtyNative.OReadWrite | UnixPtyNative.GetONoCtty()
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
                if UnixPtyNative.SetFdCloExec(masterFd) != 0 {
                    let err = Marshal.GetLastPInvokeError()
                    throw InvalidOperationException("fcntl(masterFd, F_SETFD, FD_CLOEXEC) failed with errno $err.")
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
                    throw InvalidOperationException("open('$slavePath', O_RDWR|O_NOCTTY) failed with errno $err.")
                }
                if UnixPtyNative.SetFdCloExec(keepAliveSlaveFd) != 0 {
                    let err = Marshal.GetLastPInvokeError()
                    throw InvalidOperationException("fcntl(keepAliveSlaveFd, F_SETFD, FD_CLOEXEC) failed with errno $err.")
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
                    out let childPid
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
                    slavePath,
                    handedMaster,
                    handedSlave,
                    parentOom,
                    targetChildOom,
                    options.TimeProvider ?? TimeProvider.System,
                    options.OnOutputChunk,
                    options.OnExit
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

            let openFlags = UnixPtyNative.OReadWrite | UnixPtyNative.GetONoCtty()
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
                let _ = UnixPtyNative.SetFdCloExec(masterFd)
                let nonblockingErr = S3PtyShimNative.SetNonBlocking(masterFd)
                if nonblockingErr != 0 {
                    return PosixSpawnProbeResult(nonblockingErr, "NONBLOCK_ERRNO=$nonblockingErr", false)
                }
                let _ = UnixPtyNative.GrantPt(masterFd)
                let _ = UnixPtyNative.UnlockPt(masterFd)
                let slavePath = UnixPtyNative.GetSlavePath(masterFd)
                keepAliveSlaveFd = UnixPtyNative.OpenPath(slavePath, openFlags)
                if keepAliveSlaveFd >= 0 {
                    let _ = UnixPtyNative.SetFdCloExec(keepAliveSlaveFd)
                }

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
