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
        internal let Completion Task

        internal init(owner OwnedTaskScope, run Func[CancellationToken, Task], caller CancellationToken) {
            this.owner = owner
            handle = owner.Spawn(run, caller)
            Completion = handle.Completion
            Completion.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(owner.Dispose)
        }

        internal func CancelAndDrain(clock TimeProvider) Task ->
            owner.ShutdownAsync(Limits.AbortedShutdownDrainTimeout, clock)
        internal func Cancel() -> owner.Dispose()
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
            if engine.IsClosingLocked { throw ObjectDisposedException("EngineScope") }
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

    internal func Stop() {
        var pending Attempt?
        lock engine.SessionGate { pending = current }
        pending?.Cancel()
    }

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
        let flushFailure = await CaptureFailureAsync(engine.HostEvents.FlushAsync(token)).ConfigureAwait(false)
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
