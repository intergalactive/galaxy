package Galaxy.Runtime.Host

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.IO
import System.Threading
import System.Threading.Tasks

internal sealed class StdioLifetime(runtime StandaloneRuntime, clock TimeProvider, signals ProcessSignals) {
    private let wake AutoResetEvent = AutoResetEvent(false)
    private let reply ShutdownReply = ShutdownReply()
    private var readerDone int32
    private var inputEnded int32
    private var connectionDone int32
    private var finalFrameLost int32
    private var readerError WrapperDiagnostic?
    private var writeError WrapperDiagnostic?
    private var stopped int32
    private let poll TimeSpan = TimeSpan.FromMilliseconds(250)

    internal func Run(serverId uint32, framing FramingKind, stderr TextWriter?) WrapperDiagnostic? {
        var connectionId = 0U
        var failure WrapperDiagnostic?
        try {
            let output = StandalonePlatform.OpenStdout()
            connectionId = WrapperProbe.OpenConnection(runtime, serverId, framing, bytes -> Write(output, bytes),
                OnReplyFlushed, OnInputEnded, OnConnectionDone, () -> Volatile.Write(ref finalFrameLost, 1))
            if connectionId == 0U {
                failure = WrapperDiagnostic("S01-017")
            } else {
                let input = Console.OpenStandardInput()
                let _ = DedicatedThreadFactory.Start(DedicatedThreadNames.RuntimeStdio,
                    ThreadStart(() -> Read(input, connectionId)))
                failure = Supervise()
            }
        } catch (error IOException) {
            failure = IoFailure(error)
        } catch (error System.ComponentModel.Win32Exception) {
            failure = IoFailure(error)
        } catch (Exception) {
            failure = WrapperDiagnostic("S01-022")
        } finally {
            Volatile.Write(ref stopped, 1)
        }

        let shutdown = StandaloneShutdown(runtime, clock, reply, signals)
        let (drained, serverStopped, hostStopped, hostTimedOut) = shutdown.RunAsync(serverId, connectionId).Result
        if hostTimedOut { WrapperDiagnostic.ShutdownFailure(serverStopped, false).ReportHostTimeoutAndExit(stderr) }
        if !reply.HasArrived {
            failure ??= Volatile.Read(in writeError)
            // A fatal framing error succeeds only if its final error frame reached stdout.
            if failure == nil && (!drained || Volatile.Read(in finalFrameLost) != 0) {
                failure = WrapperDiagnostic("S01-019")
            }
            if failure != nil { return failure }
        }
        return if serverStopped && hostStopped { nil } else { WrapperDiagnostic.ShutdownFailure(serverStopped, hostStopped) }
    }

    internal func Finish(failure WrapperDiagnostic?, stderr TextWriter?, cleanup Action) int32 {
        if failure != nil && reply.HasArrived {
            // Close can still ask for cleanup, but the reply's hard exit must never wait for the filesystem.
            let _ = signals.CloseArrival.ContinueWith(_ -> CompleteShutdown(cleanup), TaskScheduler.Default)
            failure.ReportUntil(stderr, clock, reply.Timestamp, ShutdownReply.ExitBudget)
            StandalonePlatform.ExitImmediately(1)
            return 1
        }
        CompleteShutdown(cleanup)
        if failure == nil { return 0 }
        // The exit status is decided. A full stderr pipe must not hold the process past the exit budget.
        if !failure.ReportWithin(stderr, clock, ShutdownReply.ExitBudget) { StandalonePlatform.ExitImmediately(1) }
        return 1
    }

    private func CompleteShutdown(cleanup Action) {
        // Windows may terminate the process as soon as the Close callback returns.
        cleanup()
        WrapperProbe.CompleteShutdown(signals)
    }

    private func Supervise() WrapperDiagnostic? {
        var first = true
        while !reply.HasArrived && Volatile.Read(in connectionDone) == 0 && !signals.Requested {
            if let error = Volatile.Read(in readerError) { return error }
            if let error = Volatile.Read(in writeError) { return error }
            WaitForWake(if first { "supervising" } else { nil })
            first = false
        }
        if reply.HasArrived { return nil }
        if signals.Requested && Volatile.Read(in readerDone) == 0 && Volatile.Read(in connectionDone) == 0 {
            Volatile.Write(ref stopped, 1)
            WaitForWake("reader-grace")
        }
        return Volatile.Read(in readerError)
    }

    private func WaitForWake(stage string?) {
        using let timer = clock.CreateTimer((_) -> { let _ = wake.Set() }, nil, poll, Timeout.InfiniteTimeSpan)
        if stage != nil { WrapperProbe.Stage(stage) }
        let _ = wake.WaitOne()
    }

    private func OnReplyFlushed(timestamp int64) {
        reply.Mark(timestamp)
        let _ = wake.Set()
    }

    private func OnInputEnded() {
        Volatile.Write(ref inputEnded, 1)
        WrapperProbe.InputEnded()
    }

    private func OnConnectionDone() {
        Volatile.Write(ref connectionDone, 1)
        let _ = wake.Set()
    }

    private func Read(input Stream, connectionId uint32) {
        var failure WrapperDiagnostic?
        try {
            WrapperProbe.BeforeRead()
            let buffer = [64 * 1024]uint8
            var first = true
            while MayRead() {
                if first {
                    first = false
                    WrapperProbe.BeforeFirstRead()
                }
                let count = input.Read(buffer, 0, buffer.Length)
                if !MayRead() { break }
                if count == 0 {
                    runtime.ConnectionCompleteInput(connectionId)
                    break
                }
                if !WrapperProbe.WriteInputAsync(runtime, connectionId, ReadOnlyMemory[uint8](buffer, 0, count)).Result {
                    if MayRead() { failure = WrapperDiagnostic("S01-018") }
                    break
                }
            }
        } catch (error IOException) {
            failure = IoFailure(error)
        } catch (Exception) {
            failure = WrapperDiagnostic("S01-022")
        } finally {
            Volatile.Write(ref readerError, failure)
            Volatile.Write(ref readerDone, 1)
            let _ = wake.Set()
        }
    }

    private func MayRead() bool ->
        Volatile.Read(in stopped) == 0 && Volatile.Read(in inputEnded) == 0 && !signals.Requested && !reply.HasArrived

    private func Write(output Stream, bytes ReadOnlyMemory[uint8]) {
        try {
            WrapperProbe.BeforeWrite()
            output.Write(bytes.Span)
            output.Flush()
        } catch (error IOException) {
            let _ = Interlocked.CompareExchange(ref writeError, IoFailure(error), nil)
            WrapperProbe.Stage("write-error")
            let _ = wake.Set()
            rethrow
        }
    }

    private func IoFailure(error Exception) WrapperDiagnostic -> WrapperDiagnostic("S01-020", "error", error.Message)
}

internal sealed class ShutdownCutoff(started int64, budget TimeSpan) {
    shared {
        internal func Evaluate(clock TimeProvider, close ShutdownCutoff?, reply ShutdownCutoff?, timestamp int64,
                               host ShutdownCutoff? = nil) (ShutdownCutoff?, bool) {
            let closeTime = close?.Remaining(clock, timestamp) ?? TimeSpan.MaxValue
            let replyTime = reply?.Remaining(clock, timestamp) ?? TimeSpan.MaxValue
            // An overall deadline may take over only if its trigger preceded the host cutoff.
            let keepHost = host != nil && !TriggeredBefore(clock, close, host) && !TriggeredBefore(clock, reply, host)
            let active = if keepHost { host } else if closeTime <= replyTime { close } else { reply }
            return (active, active == nil || active.Remaining(clock, timestamp) > TimeSpan.Zero)
        }

        private func TriggeredBefore(clock TimeProvider, trigger ShutdownCutoff?, cutoff ShutdownCutoff) bool ->
            trigger != nil && cutoff.Remaining(clock, trigger.Started) > TimeSpan.Zero
    }

    internal let Started int64 = started
    internal let Budget TimeSpan = budget
    internal func Remaining(clock TimeProvider, now int64) TimeSpan ->
        Budget - clock.GetElapsedTime(Started, now)
}

internal sealed class ShutdownReply {
    shared {
        internal let ExitBudget TimeSpan = TimeSpan.FromSeconds(5)
        private let DiagnosticDeliveryBudget TimeSpan = TimeSpan.FromMilliseconds(100)
        internal prop TeardownBudget TimeSpan -> ExitBudget - DiagnosticDeliveryBudget
    }
    private let arrived TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var cutoff ShutdownCutoff?
    internal prop HasArrived bool -> Cutoff != nil
    internal prop Arrival Task -> arrived.Task
    internal prop Cutoff ShutdownCutoff? -> Volatile.Read(in cutoff)
    internal prop Timestamp int64 -> Cutoff!!.Started

    internal func Mark(value int64) {
        Volatile.Write(ref cutoff, ShutdownCutoff(value, TeardownBudget))
        arrived.SetResult()
    }
}

internal sealed class StandaloneShutdown(runtime StandaloneRuntime, clock TimeProvider, reply ShutdownReply, signals ProcessSignals) {
    private sealed class Completion(clock TimeProvider) {
        private let gate object = Object()
        private let finished TaskCompletionSource[(bool, int64)] =
            TaskCompletionSource[(bool, int64)](TaskCreationOptions.RunContinuationsAsynchronously)
        internal prop Notification Task -> finished.Task

        internal func Publish(succeeded bool) {
            lock gate { let _ = finished.TrySetResult((succeeded, clock.GetTimestamp())) }
        }

        internal func Observe() (bool, bool, int64) {
            lock gate {
                if finished.Task.IsCompletedSuccessfully {
                    let (succeeded, timestamp) = finished.Task.Result
                    return (true, succeeded, timestamp)
                }
                return (false, false, clock.GetTimestamp())
            }
        }
    }

    private let closeBudget TimeSpan = TimeSpan.FromSeconds(30)
    private let hostBudget TimeSpan = TimeSpan.FromSeconds(5)

    internal async func RunAsync(serverId uint32, connectionId uint32) Task[(bool, bool, bool, bool)] {
        let drained = connectionId == 0U || await DrainAsync(connectionId).ConfigureAwait(false)
        // The core runs the shared server attempt on its worker and applies the ordinary 30 s + 5 s budget.
        let stopping = WaitAsync(runtime.ServerShutdownAsync(serverId))
        WrapperProbe.ServerShutdownArmed()
        let stopped = await stopping.ConfigureAwait(false)
        if !stopped { let _ = runtime.ServerBeginShutdown(serverId) }
        let hostCutoff = if reply.Cutoff == nil && signals.CloseCutoff == nil {
            ShutdownCutoff(clock.GetTimestamp(), hostBudget)
        } else { nil }
        let finalizing = WaitForCompletionAsync(StartFinalizer(serverId), hostCutoff)
        WrapperProbe.HostShutdownWaitStarted()
        let (finalized, hostTimedOut) = await finalizing.ConfigureAwait(false)
        return (drained, stopped, finalized, hostTimedOut)
    }

    internal async func DrainAsync(connectionId uint32) Task[bool] {
        let started = clock.GetTimestamp()
        for var attempt = 0; attempt < 30; attempt++ {
            let available = closeBudget - clock.GetElapsedTime(started)
            if available <= TimeSpan.Zero || !BeforeCutoff(clock.GetTimestamp()) { break }
            let interval = uint32(Math.Clamp(Math.Ceiling(available.TotalMilliseconds), 1.0, 1000.0))
            let close = WrapperProbe.CloseConnectionAsync(runtime, connectionId, interval, clock)
            if await WaitAsync(close).ConfigureAwait(false) { return true }
        }
        return false
    }

    private func StartFinalizer(serverId uint32) Completion {
        let completion = Completion(clock)
        // The background worker owns finalization even if the supervisor times out.
        try {
            let _ = DedicatedThreadFactory.Start("runtime-host-shutdown", ThreadStart(() -> FinalizeHost(serverId, completion)))
        } catch (Exception) {
            completion.Publish(false)
        }
        return completion
    }

    private func FinalizeHost(serverId uint32, completion Completion) {
        try {
            let _ = WrapperProbe.FinalizeHostAsync(runtime, serverId, completion.Publish).Result
        } catch (Exception) {
            completion.Publish(false)
        }
    }

    internal async func WaitAsync(work Task[bool]) Task[bool] {
        let completion = Completion(clock)
        let _ = StampCompletionAsync(work, completion)
        let (succeeded, _) = await WaitForCompletionAsync(completion, nil).ConfigureAwait(false)
        return succeeded
    }

    private async func WaitForCompletionAsync(completion Completion, hostCutoff ShutdownCutoff?) Task[(bool, bool)] {
        try {
            for {
                let close = signals.CloseCutoff
                let flushed = reply.Cutoff
                let (cutoff, _) = ShutdownCutoff.Evaluate(clock, close, flushed, clock.GetTimestamp(), hostCutoff)
                let expired = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
                using let timer = if cutoff != nil {
                    BudgetDeadline(clock, cutoff.Started, cutoff.Budget, () -> { let _ = expired.TrySetResult() })
                } else { nil }
                timer?.Arm()
                if close != nil && flushed != nil { WrapperProbe.CloseAndReplyArmed() }
                let pending = List[Task]{expired.Task}
                if close == nil { pending.Add(signals.CloseArrival) }
                if flushed == nil { pending.Add(reply.Arrival) }
                pending.Add(completion.Notification)
                let _ = await Task.WhenAny(pending).ConfigureAwait(false)
                if hostCutoff != nil { WrapperProbe.BeforeHostCompletionObservation() }
                // Observe completion and its timestamp together, independently of notification order.
                let (completed, succeeded, timestamp) = completion.Observe()
                let (active, before) = ShutdownCutoff.Evaluate(clock, signals.CloseCutoff, reply.Cutoff, timestamp, hostCutoff)
                if !before { return (false, Object.ReferenceEquals(active, hostCutoff)) }
                if completed { return (succeeded, false) }
                // Re-arm if a cutoff arrived while waiting.
            }
        } catch (Exception) {
            return (false, false)
        }
    }

    private async func StampCompletionAsync(work Task[bool], completion Completion) Task {
        var succeeded = false
        try {
            succeeded = await work.ConfigureAwait(false)
        } catch (Exception) { }
        completion.Publish(succeeded)
    }

    private func BeforeCutoff(timestamp int64) bool {
        let (_, before) = ShutdownCutoff.Evaluate(clock, signals.CloseCutoff, reply.Cutoff, timestamp)
        return before
    }
}
