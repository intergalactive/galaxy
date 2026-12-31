package Galaxy.Runtime.Core

import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import System.Collections.Generic
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class SessionSendRpc {
    internal const WrappedResponseSchemaFeature string = "sendResponseSchemaEnvelope"

    internal func Register(registry NativeHandlerRegistry) {
        registry.RegisterSendWithResponseSchema(SendAsync)
        registry.RegisterSessionWithConnection("session.sendAndWait", SendAndWaitAsync)
        registry.RegisterSessionWithConnection("session.sendMessages", SendBatchAsync)
    }

    private func Experimental(connection ConnectionScope) bool ->
        connection.IsDirect || connection.HasExperimentalOptIn

    private func WatchReplayDecision(connection ConnectionScope, session SessionScope, args JsonElement) System.IDisposable? ->
        session.Engine.Fetch.ReplayRun?.WatchDecision(connection, session.PublicId, EventEmissionFields.Text(args, "clientTurnId"))

    private func ReadyRoute(session SessionScope) LiveSession {
        let route = session.Route!!
        let slot = route.QueueAndTurn.Drainer.Driver
        if !slot.HasValue { let _ = slot.TrySet(SessionRunDriver(route)) }
        return route
    }

    private async func SendAsync(connection ConnectionScope, session SessionScope, args JsonElement,
                                 token CancellationToken, structured bool) Task[JsonElement] {
        using let decision = WatchReplayDecision(connection, session, args)
        try {
            let id = await ReadyRoute(session).QueueAndTurn.Admission.SendAsync(args, token,
                SendAdmissionOptions(Experimental: Experimental(connection), Structured: structured)).ConfigureAwait(false)
            if EventEmissionFields.BooleanOption(args, "wait", false) {
                await session.EventDelivery.DrainDispatchedAsync().WaitAsync(token).ConfigureAwait(false)
            }
            return JsonSerializer.SerializeToElement(SendResult{MessageId: id}, RpcJsonContext.Default.SendResult)
        } catch (error MessageCompletionException) {
            await session.EventDelivery.DrainDispatchedAsync().WaitAsync(token).ConfigureAwait(false)
            throw CompletionError(error)
        }
    }

    private async func SendBatchAsync(connection ConnectionScope, session SessionScope, args JsonElement,
                                      token CancellationToken) Task[JsonElement] {
        using let decision = WatchReplayDecision(connection, session, args)
        let route = ReadyRoute(session)
        let request = SendRequests.ReadBatch(args, Experimental(connection), route.Key.Id)
        let waiter = if request.Options.Wait { SendDrainWait() } else { nil }
        let batch = await route.QueueAndTurn.Admission.SendBatchAsync(request, token, waiter).ConfigureAwait(false)
        if waiter != nil {
            try { await route.QueueAndTurn.Drainer.WaitForSendAsync(waiter, token).ConfigureAwait(false) }
            catch (error MessageCompletionException) {
                await session.EventDelivery.DrainDispatchedAsync().WaitAsync(token).ConfigureAwait(false)
                throw CompletionError(error)
            }
            await session.EventDelivery.DrainDispatchedAsync().WaitAsync(token).ConfigureAwait(false)
        }
        return JsonSerializer.SerializeToElement(SendMessagesResult{MessageIds: List[string](batch.Items.Select(item -> item.MessageId))},
            RpcJsonContext.Default.SendMessagesResult)
    }

    private async func SendAndWaitAsync(connection ConnectionScope, session SessionScope, args JsonElement,
                                         token CancellationToken) Task[JsonElement] {
        using let decision = WatchReplayDecision(connection, session, args)
        let route = ReadyRoute(session)
        let events = route.Events
        let id = SessionId.Mint()
        let completion = events.WatchMessage(id)
        let waiter = SendDrainWait(() -> events.RemoveMessageWatch(id))
        try {
            let _ = await route.QueueAndTurn.Admission.SendAsync(args, token, SendAdmissionOptions(MessageId: id,
                Experimental: Experimental(connection), CompletionWaiter: waiter)).ConfigureAwait(false)
            let reached = await route.QueueAndTurn.Drainer.ReachesSendBoundaryAsync(completion, token).ConfigureAwait(false)
            let finished = if reached { await completion.ConfigureAwait(false) } else { events.MessageAtClose(id) }
            if finished.Terminal != nil {
                await DrainCompletionAsync(session, waiter, EventEmissionFields.BooleanOption(args, "wait", false), token)
                    .ConfigureAwait(false)
            } else if finished.Response != nil {
                await session.EventDelivery.DrainDispatchedAsync().WaitAsync(token).ConfigureAwait(false)
            }
            let response = if let assistant = finished.Response {
                if let delivered = events.ExternalizeLive(assistant) {
                    JsonSerializer.SerializeToElement(delivered, SessionEventsJsonContext.Default.SessionEventEnvelope)
                } else { default(JsonElement) }
            } else { default(JsonElement) }
            return JsonSerializer.SerializeToElement(SendAndWaitResult{
                MessageId: id, Response: response, Aborted: finished.Aborted, CompletionEventId: finished.Terminal?.Id
            }, RpcJsonContext.Default.SendAndWaitResult)
        } catch (error MessageCompletionException) {
            await DrainCompletionAsync(session, waiter,
                EventEmissionFields.BooleanOption(args, "wait", false), token).ConfigureAwait(false)
            throw CompletionError(error)
        } finally {
            events.RemoveMessageWatch(id)
        }
    }

    private func CompletionError(error MessageCompletionException) StructuredRequestException ->
        StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InternalError, error.Message,
            RequestErrorFinalization.StringData("completionEventId", error.EventId)))

    private async func DrainCompletionAsync(session SessionScope, waiter SendDrainWait, wait bool,
                                            token CancellationToken) Task {
        let route = session.Route!!
        if wait {
            await route.QueueAndTurn.Drainer.WaitForSendAsync(waiter, token, reportRunFailure: false).ConfigureAwait(false)
        } else {
            await route.Events.DrainAsync().WaitAsync(token).ConfigureAwait(false)
        }
        await session.EventDelivery.DrainDispatchedAsync().WaitAsync(token).ConfigureAwait(false)
    }
}
