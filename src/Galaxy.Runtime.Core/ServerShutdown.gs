package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import Galaxy.Contracts
import System
import System.Runtime.ExceptionServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal sealed class ServerShutdown {
    shared {
        internal const Method string = "runtime.shutdown"

        internal func Register(registry NativeHandlerRegistry) {
            registry.RegisterServerWithConnection(Method, InvokeAsync)
        }

        private func ArmDeadline(deadline BudgetDeadline) {
            try {
                deadline.Arm()
            } catch (Exception) {
                deadline.Dispose()
                rethrow
            }
        }

        private func ReleaseDeadlineOnCompletion(result Task[bool], deadline BudgetDeadline) Task[bool] {
            result.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(deadline.Dispose)
            return result
        }

        private async func WorkWonAsync(work Task, expiry Task) Task[bool] ->
            Object.ReferenceEquals(await Task.WhenAny(work, expiry).ConfigureAwait(false), work)

        private async func InvokeAsync(connection ConnectionScope, args JsonElement, token CancellationToken) Task[JsonElement] {
            if let error = RequestAdmission.CheckShutdownCaller(connection) {
                throw StructuredRequestException(error)
            }
            token.ThrowIfCancellationRequested()
            if args.ValueKind != JsonValueKind.Undefined &&
                (args.ValueKind != JsonValueKind.Object ||
                    (args.TryGetProperty("force", out let force) && !(force.ValueKind is JsonValueKind.True or JsonValueKind.False))) {
                throw StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams, "Invalid params", nil))
            }
            let engine = connection.Engine
            await engine.Process.SessionHost.AuthorizeRuntimeShutdownAsync(connection, token).ConfigureAwait(false)
            let attempt = engine.Shutdown.Start(token)
            await attempt.Completion.WaitAsync(token).ConfigureAwait(false)
            return JsonSerializer.SerializeToElement(RuntimeShutdownResult(), RpcJsonContext.Default.RuntimeShutdownResult)
        }
    }

    internal sealed class Attempt {
        private let owner OwnedTaskScope
        private let handle OwnedTaskHandle
        private let drainGate object = Object()
        private let drainExpired TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private var drainCompletion Task?
        private var drainDeadline BudgetDeadline?
        private var drainStart int64
        private var drainBudget TimeSpan
        internal let Completion Task

        internal init(owner OwnedTaskScope, run Func[CancellationToken, Task], caller CancellationToken) {
            this.owner = owner
            handle = owner.Spawn(run, caller)
            Completion = handle.Completion
            Completion.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(owner.Dispose)
        }

        internal func CancelAndDrainAsync(clock TimeProvider, start int64, budget TimeSpan) Task {
            lock drainGate { StartDrainLocked(clock, start, budget) }
            return WaitForDrainAsync()
        }

        internal func WaitForDrainAsync() Task {
            var completion Task
            lock drainGate { completion = drainCompletion!! }
            return Task.WhenAny(completion, drainExpired.Task)
        }

        internal func ClaimTimeout(clock TimeProvider, start int64, ref claimed int32) bool? {
            lock drainGate {
                if Interlocked.Exchange(ref claimed, 1) != 0 { return nil }
                let completed = Completion.IsCompleted
                if !completed {
                    StartDrainLocked(clock, start, Limits.ServerShutdownTimeout + Limits.AbortedShutdownDrainTimeout)
                }
                return completed
            }
        }

        private func StartDrainLocked(clock TimeProvider, start int64, budget TimeSpan) {
            if drainCompletion?.IsCompleted == true { return }
            ArmDrainCutoffLocked(clock, start, budget)
            if drainCompletion == nil {
                let completion = owner.RequestDisposal()
                drainCompletion = completion
                completion.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(ReleaseDrainDeadline)
            }
        }

        private func ArmDrainCutoffLocked(clock TimeProvider, start int64, budget TimeSpan) {
            if drainExpired.Task.IsCompleted { return }
            let now = clock.GetTimestamp()
            if drainDeadline != nil &&
               drainBudget - clock.GetElapsedTime(drainStart, now) <= budget - clock.GetElapsedTime(start, now) { return }

            let deadline = BudgetDeadline(clock, start, budget, () -> { let _ = drainExpired.TrySetResult() })
            ArmDeadline(deadline)
            drainDeadline?.Dispose()
            drainDeadline = deadline
            drainStart = start
            drainBudget = budget
        }

        private func ReleaseDrainDeadline() {
            lock drainGate {
                drainDeadline?.Dispose()
                drainDeadline = nil
            }
        }

        internal func CompletesBeforeTimeoutAsync(clock TimeProvider, start int64) Task[bool] {
            let cutoff = ShutdownCutoff(this, clock, start)
            let deadline = BudgetDeadline(clock, start, Limits.ServerShutdownTimeout, cutoff.OnDeadline)
            ArmDeadline(deadline)
            return ReleaseDeadlineOnCompletion(cutoff.WaitAsync(), deadline)
        }

    }

    private sealed class ShutdownCutoff(attempt Attempt, clock TimeProvider, start int64) {
        private let deadlineDecision TaskCompletionSource[bool] =
            TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        private var claimed int32

        internal func OnDeadline() {
            try {
                if let completed = attempt.ClaimTimeout(clock, start, ref claimed) {
                    deadlineDecision.SetResult(completed)
                }
            } catch (error Exception) {
                deadlineDecision.SetException(error)
            }
        }

        internal async func WaitAsync() Task[bool] {
            if await WorkWonAsync(attempt.Completion, deadlineDecision.Task).ConfigureAwait(false) {
                if Interlocked.Exchange(ref claimed, 1) == 0 { return true }
            }
            return await deadlineDecision.Task.ConfigureAwait(false)
        }
    }

    private let engine EngineScope
    // Both attempt publication and session adoption use the routing gate.
    private var current Attempt?
    private let replyFlushed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var standaloneReplyObserver Action[int64]?
    internal prop ReplyFlushed Task -> replyFlushed.Task

    internal init(engine EngineScope) { this.engine = engine }

    internal func Start(caller CancellationToken) Attempt {
        caller.ThrowIfCancellationRequested()
        lock engine.SessionGate {
            if engine.IsClosingLocked || engine.IsFinalizationClaimedLocked { throw ObjectDisposedException("EngineScope") }
            if let prior = current {
                if !prior.Completion.IsCompleted || prior.Completion.IsCompletedSuccessfully { return prior }
            }
            engine.BeginShutdownPreparation()
            let owner = engine.CreateOwnedTaskScope()
            try {
                using let origin = engine.HostEvents.EnterOrigin()
                using let request = RuntimeContext.Dispatch.Push(nil)
                using let client = RuntimeContext.CurrentClientRequest.Push(nil)
                let attempt = Attempt(owner, RunAsync, caller)
                current = attempt
                return attempt
            } catch (Exception) {
                owner.Dispose()
                engine.FinishShutdownPreparation()
                rethrow
            }
        }
    }

    internal prop CurrentAttemptLocked Attempt? -> current

    internal func ObserveStandaloneReply(observer Action[int64]) {
        if Interlocked.CompareExchange(ref standaloneReplyObserver, observer, nil) != nil {
            throw InvalidOperationException("The standalone shutdown reply already has an observer.")
        }
    }

    internal func MarkReplyFlushed() {
        let timestamp = engine.Clock.GetTimestamp()
        if replyFlushed.TrySetResult() { Volatile.Read(in standaloneReplyObserver)?.Invoke(timestamp) }
    }

    private async func RunAsync(token CancellationToken) Task {
        let host = engine.Process.SessionHost
        await FinishPreparationAsync(InvokeStage(() -> host.PrepareServerShutdownAsync(engine, token), token)).ConfigureAwait(false)

        var first ExceptionDispatchInfo? = nil
        for session in engine.SnapshotSessionsForShutdown() {
            token.ThrowIfCancellationRequested()
            let failure = await CaptureFailureAsync(session.ShutdownAsync(SessionShutdownKind.ServerShutdown, token)).ConfigureAwait(false)
            first ??= failure
        }
        token.ThrowIfCancellationRequested()
        let hostFailure = await CaptureFailureAsync(InvokeStage(() -> host.ShutdownServerAsync(engine, token), token)).ConfigureAwait(false)
        first ??= hostFailure
        token.ThrowIfCancellationRequested()
        let flushFailure = await CaptureFailureAsync(engine.HostEvents.DrainPendingAsync(token)).ConfigureAwait(false)
        first ??= flushFailure
        token.ThrowIfCancellationRequested()
        first?.Throw()
    }

    private async func FinishPreparationAsync(preparing Task) Task {
        try {
            await preparing.ConfigureAwait(false)
        } finally {
            engine.FinishShutdownPreparation()
        }
    }

    private func InvokeStage(run Func[Task], token CancellationToken) Task {
        try {
            token.ThrowIfCancellationRequested()
            return run.Invoke()
        } catch (error Exception) {
            return Task.FromException(error)
        }
    }

    private async func CaptureFailureAsync(pending Task) Task[ExceptionDispatchInfo?] {
        try {
            await pending.ConfigureAwait(false)
            return nil
        } catch (error Exception) {
            return ExceptionDispatchInfo.Capture(error)
        }
    }
}
