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

        internal func CompletesWithinAsync(work Task, clock TimeProvider, start int64, budget TimeSpan,
                                           sharedExpiry TaskCompletionSource? = nil) Task[bool] {
            if work.IsCompleted { return Task.FromResult(true) }
            let expired = sharedExpiry ?? TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            let deadline = BudgetDeadline(clock, start, budget, () -> { let _ = expired.TrySetResult() })
            ArmDeadline(deadline)
            return ReleaseDeadlineOnCompletion(WorkWonAsync(work, expired.Task), deadline)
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
            if let dispatch = RuntimeContext.Dispatch.Current { dispatch.OnReplyFlushed = engine.Shutdown.MarkReplyFlushed }
            return JsonSerializer.SerializeToElement(RuntimeShutdownResult(), RpcJsonContext.Default.RuntimeShutdownResult)
        }
    }

    internal sealed class Attempt {
        private let owner OwnedTaskScope
        private let handle OwnedTaskHandle
        private let drainExpired TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Completion Task

        internal init(owner OwnedTaskScope, run Func[CancellationToken, Task], caller CancellationToken) {
            this.owner = owner
            handle = owner.Spawn(run, caller)
            Completion = handle.Completion
            Completion.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(owner.Dispose)
        }

        internal async func CancelAndDrainAsync(clock TimeProvider, start int64, budget TimeSpan) Task {
            // Both the embedding timeout and final host teardown respect the earliest drain deadline.
            let _ = await CompletesWithinAsync(owner.RequestDisposal(), clock, start, budget, drainExpired).ConfigureAwait(false)
        }

        internal func CompletesBeforeTimeoutAsync(clock TimeProvider, start int64) Task[bool] {
            let cutoff = ShutdownCutoff(this)
            let deadline = BudgetDeadline(clock, start, Limits.ServerShutdownTimeout, cutoff.OnDeadline)
            ArmDeadline(deadline)
            return ReleaseDeadlineOnCompletion(cutoff.WaitAsync(), deadline)
        }

        internal func Cancel() -> owner.Dispose()
    }

    private sealed class ShutdownCutoff(attempt Attempt) {
        private let deadlineDecision TaskCompletionSource[bool] =
            TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        private var claimed int32

        internal func OnDeadline() {
            if Interlocked.Exchange(ref claimed, 1) != 0 { return }
            let completed = attempt.Completion.IsCompleted
            if !completed { attempt.Cancel() }
            deadlineDecision.SetResult(completed)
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

    private func MarkReplyFlushed() { let _ = replyFlushed.TrySetResult() }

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
