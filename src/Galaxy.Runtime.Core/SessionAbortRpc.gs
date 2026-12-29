package Galaxy.Runtime.Core

import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import System
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class SessionAbortOptions(ClearPendingItems bool = false, WaitForNotificationTurnsToDrain bool = true,
                                       HadAbortableWork bool = false)

internal data class SessionAbortHooks(ClearPendingItems Func[CancellationToken, Task]? = nil,
                                     HasAbortableWork Func[bool]? = nil,
                                     CancelProcessing Func[Task]? = nil,
                                     StopAutopilot Func[Task]? = nil,
                                     WaitForNotificationTurnsToDrain Func[CancellationToken, Task]? = nil)

internal shared class SessionAbortRpc {
    internal func Register(registry NativeHandlerRegistry) ->
        registry.RegisterSessionWithScope("session.abort", HandleAsync)

    private async func HandleAsync(session SessionScope, args JsonElement, token CancellationToken) Task[JsonElement] {
        let reason = if args.TryGetProperty("reason", out let raw) {
            if raw.ValueKind == JsonValueKind.String { raw.GetString()!! } else { "" }
        } else { SessionAbortParamsReason.UserInitiated }
        let result = await AbortAsync(session.Route!!, reason, SessionAbortOptions(), token).ConfigureAwait(false)
        return JsonSerializer.SerializeToElement(result, RpcJsonContext.Default.SessionAbortResult)
    }

    internal async func AbortAsync(route LiveSession, reason string, options SessionAbortOptions,
                                   token CancellationToken) Task[SessionAbortResult] {
        if reason is not (SessionAbortParamsReason.UserInitiated or SessionAbortParamsReason.UserAbort) {
            return SessionAbortResult{Success: false, Error: "Invalid abort reason."}
        }
        let turn = route.QueueAndTurn
        let events = route.Events
        let drainer = turn.Drainer
        let store = route.PendingRequests.Store
        let hooks = if turn.AbortHooks.TryGet(out let installed) { installed } else { nil }
        var request DrainAbortRequest? = nil
        var drain Func[Func[PendingRequestEvent, Task], Task]? = nil
        var queueChanged = false
        try {
            var cleared = false
            if options.ClearPendingItems {
                cleared = await turn.Queue.ClearPendingForAbortAsync(token).ConfigureAwait(false)
                if hooks?.ClearPendingItems != nil { await hooks.ClearPendingItems(token).ConfigureAwait(false) }
            }
            await events.CommitAbortAsync(reason, () -> {
                let hadWork = cleared || options.HadAbortableWork || turn.Queue.HasAbortableWork || drainer.IsProcessing ||
                    drainer.HasBackground || turn.Cancellation.HasActiveRun || store.HasPending ||
                    events.HasBackgroundMessages || hooks?.HasAbortableWork?.Invoke() == true
                queueChanged = turn.Queue.ClearForAbortLocked()
                if !hadWork || drainer.HasUserAbort { return false }
                request = drainer.BeginUserAbort()
                return true
            }, record -> {
                drain = store.ClaimAbort()
                ObserveCallbacks(turn.Cancellation.AbortUserWorkAsync(reason, turn.Queue.HasReservedItem))
                events.AbortBackgroundMessages(record)
            }, token).ConfigureAwait(false)
            if let owned = request {
                try {
                    await FinishAbortAsync(route, drain!!, hooks, queueChanged).ConfigureAwait(false)
                } finally { drainer.FinishUserAbortCleanup(owned) }
            } else if queueChanged {
                await EmitQueueChangeAsync(route).ConfigureAwait(false)
            }
            if options.WaitForNotificationTurnsToDrain && hooks?.WaitForNotificationTurnsToDrain != nil {
                await hooks.WaitForNotificationTurnsToDrain(token).ConfigureAwait(false)
            }
            return SessionAbortResult{Success: true}
        } catch (OperationCanceledException) when (token.IsCancellationRequested) {
            rethrow
        } catch (Exception) {
            if let owned = request { drainer.FinishUserAbortCleanup(owned) }
            return SessionAbortResult{Success: false, Error: "Failed to abort session."}
        }
    }

    private func ObserveCallbacks(callbacks Task) {
        // A callback can wait for the drain that this RPC is releasing.
        if callbacks.IsCompleted { let _ = callbacks.Exception }
        else { callbacks.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> { let _ = callbacks.Exception }) }
    }

    private async func FinishAbortAsync(route LiveSession, drain Func[Func[PendingRequestEvent, Task], Task],
                                       hooks SessionAbortHooks?, queueChanged bool) Task {
        let events = route.Events
        try {
            if hooks?.CancelProcessing != nil { await hooks.CancelProcessing().ConfigureAwait(false) }
        } finally {
            await drain.Invoke(event -> events.EmitAsync(route.Key.Id, EventEmission(event.Type, event.Data), CancellationToken.None))
                .ConfigureAwait(false)
        }
        if queueChanged { await EmitQueueChangeAsync(route).ConfigureAwait(false) }
        if hooks?.StopAutopilot != nil { await hooks.StopAutopilot().ConfigureAwait(false) }
    }

    private func EmitQueueChangeAsync(route LiveSession) Task {
        let builder = PendingMessagesModifiedEventBuilder()
        return route.Events.EmitAsync(route.Key.Id, EventEmission(builder.EventType, builder.BuildRawData(), true),
            CancellationToken.None)
    }
}
