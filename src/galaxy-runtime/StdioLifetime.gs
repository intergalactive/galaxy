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
    private var readerError WrapperDiagnostic?
    private var writeError WrapperDiagnostic?
    private var stopped int32
    private let poll TimeSpan = TimeSpan.FromMilliseconds(250)

    internal func Run(serverId uint32, framing FramingKind) WrapperDiagnostic? {
        var connectionId = 0U
        var failure WrapperDiagnostic?
        try {
            let output = StandalonePlatform.OpenStdout()
            connectionId = WrapperProbe.OpenConnection(runtime, serverId, framing, bytes -> Write(output, bytes),
                OnReplyFlushed, () -> Volatile.Write(ref inputEnded, 1), OnConnectionDone)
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
        let (drained, serverStopped, hostStopped) = shutdown.RunAsync(serverId, connectionId).Result
        if !reply.HasArrived {
            failure ??= Volatile.Read(in writeError)
            if failure == nil && !drained { failure = WrapperDiagnostic("S01-019") }
            if failure != nil { return failure }
        }
        return if serverStopped && hostStopped { nil } else { WrapperDiagnostic.ShutdownFailure(serverStopped, hostStopped) }
    }

    internal func ReportFailure(failure WrapperDiagnostic, stderr TextWriter?) int32 {
        if !reply.HasArrived { return failure.ReportTo(stderr) }
        failure.ReportUntil(stderr, clock, reply.Timestamp, ShutdownReply.ExitBudget)
        StandalonePlatform.ExitImmediately(1)
        return 1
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
        internal func Evaluate(clock TimeProvider, close ShutdownCutoff?, reply ShutdownCutoff?, timestamp int64) (ShutdownCutoff?, bool) {
            let closeTime = close?.Remaining(clock, timestamp) ?? TimeSpan.MaxValue
            let replyTime = reply?.Remaining(clock, timestamp) ?? TimeSpan.MaxValue
            return if closeTime <= replyTime { (close, closeTime > TimeSpan.Zero) }
                   else { (reply, replyTime > TimeSpan.Zero) }
        }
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
    private let closeBudget TimeSpan = TimeSpan.FromSeconds(30)

    internal async func RunAsync(serverId uint32, connectionId uint32) Task[(bool, bool, bool)] {
        let drained = connectionId == 0U || await DrainAsync(connectionId).ConfigureAwait(false)
        // The core runs the shared server attempt on its worker and applies the ordinary 30 s + 5 s budget.
        let stopping = WaitAsync(runtime.ServerShutdownAsync(serverId))
        WrapperProbe.ServerShutdownArmed()
        let stopped = await stopping.ConfigureAwait(false)
        if !stopped { let _ = runtime.ServerBeginShutdown(serverId) }
        let finalizing = WaitAsync(StartFinalizer(serverId))
        WrapperProbe.HostShutdownWaitStarted()
        let finalized = await finalizing.ConfigureAwait(false)
        return (drained, stopped, finalized)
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

    private func StartFinalizer(serverId uint32) Task[bool] {
        let completion = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        // Never let a synchronous prefix in a host disposer hold the process past the reply deadline.
        try {
            let _ = DedicatedThreadFactory.Start("runtime-host-shutdown", ThreadStart(() -> FinalizeHost(serverId, completion)))
        } catch (Exception) {
            completion.SetResult(false)
        }
        return completion.Task
    }

    private func FinalizeHost(serverId uint32, completion TaskCompletionSource[bool]) {
        try {
            let stopped = WrapperProbe.FinalizeHostAsync(runtime, serverId).Result
            completion.SetResult(stopped)
        } catch (Exception) { completion.SetResult(false) }
    }

    internal async func WaitAsync(work Task[bool]) Task[bool] {
        try {
            let finished = StampCompletionAsync(work)
            for {
                let close = signals.CloseCutoff
                let flushed = reply.Cutoff
                let (cutoff, _) = ShutdownCutoff.Evaluate(clock, close, flushed, clock.GetTimestamp())
                let expired = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
                using let timer = if cutoff != nil {
                    BudgetDeadline(clock, cutoff.Started, cutoff.Budget, () -> { let _ = expired.TrySetResult() })
                } else { nil }
                timer?.Arm()
                if close != nil && flushed != nil { WrapperProbe.CloseAndReplyArmed() }
                let pending = List[Task]{expired.Task}
                if close == nil { pending.Add(signals.CloseArrival) }
                if flushed == nil { pending.Add(reply.Arrival) }
                pending.Add(finished)
                let winner = await Task.WhenAny(pending).ConfigureAwait(false)
                // A timer wakeup and work completion can be delivered out of order.
                if finished.IsCompleted {
                    let (succeeded, timestamp) = await finished.ConfigureAwait(false)
                    return succeeded && BeforeCutoff(timestamp)
                }
                if Object.ReferenceEquals(winner, expired.Task) { return false }
                // A newly published cutoff may be earlier than the one we armed.
            }
        } catch (Exception) {
            return false
        }
    }

    private async func StampCompletionAsync(work Task[bool]) Task[(bool, int64)] {
        try {
            let succeeded = await work.ConfigureAwait(false)
            return (succeeded, clock.GetTimestamp())
        } catch (Exception) {
            return (false, 0L)
        }
    }

    private func BeforeCutoff(timestamp int64) bool {
        let (_, before) = ShutdownCutoff.Evaluate(clock, signals.CloseCutoff, reply.Cutoff, timestamp)
        return before
    }
}
