package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class SendAdmissionOptions(MessageId string? = nil, Visible bool = true, OwningHost bool = false,
                                          DeferInitialProcessing bool = false, BackgroundCompletion bool = false,
                                          Experimental bool = false, CompletionWaiter SendDrainWait? = nil,
                                          Structured bool = false)
internal data class SendSubmission(StartedTimestamp int64)
internal data class SendDrainReceipt(Reservation Task[Exception?]?, Failure Exception? = nil)

internal sealed class SendDrainWait(onRemoved Action? = nil) {
    private let completion TaskCompletionSource[SendDrainReceipt] =
        TaskCompletionSource[SendDrainReceipt](TaskCreationOptions.RunContinuationsAsynchronously)
    internal prop Consumption Task[SendDrainReceipt] -> completion.Task

    internal func Finish(reservation Task[Exception?]?, failure Exception? = nil) {
        let _ = completion.TrySetResult(SendDrainReceipt(reservation, failure))
    }

    internal func Clear() {
        onRemoved?.Invoke()
        Finish(nil, SessionSendAdmission.QueueCleared())
    }
}

internal enum SendRoute { Deferred, Background, Steering, Queued, Start }
internal data class SendPlan(Route SendRoute, Request ValidatedSend, SteeringConsumer Task? = nil)
internal sealed class SendDecision(route SendRoute, order int64, retryAfter TaskCompletionSource? = nil) {
    internal var Route SendRoute = route
    internal let Order int64 = order
    internal var RetryAfter TaskCompletionSource? = retryAfter
}

internal sealed class SessionSendAdmission(key RegistryKey, queue SessionQueue, drainer SessionQueueDrainer,
    isCurrent Func[bool], mode Func[SessionMode], clock TimeProvider, supportsSteering bool = true) {
    internal func CaptureFence() SendAdmissionFence -> queue.CaptureAdmissionFence(key.Generation)

    internal func SendBatchAsync(request ValidatedSendBatch, token CancellationToken, waiter SendDrainWait? = nil,
                                fence SendAdmissionFence? = nil) Task[FifoItem.Messages] ->
        queue.EnqueueMessagesAsync(request, token, waiter, fence ?? CaptureFence(),
            generation -> generation == key.Generation && isCurrent())

    internal async func SendAsync(args JsonElement, token CancellationToken = default(CancellationToken),
                                 options SendAdmissionOptions? = nil) Task[string] {
        let context = options ?? SendAdmissionOptions()
        let position = queue.ReserveFifoPosition(key.Generation)
        var waiter SendDrainWait? = nil
        var wait = false
        var messageId = ""
        var decision SendDecision
        try {
            let request = SendRequests.ReadBoundSingle(args, key.Id, context.OwningHost, context.Experimental, context.Structured)
            messageId = context.MessageId ?? SessionId.Mint()
            let submission = if context.Visible && (request.Message.Source == nil || request.Message.Source == "user") {
                SendSubmission(clock.GetTimestamp())
            } else { nil }
            wait = request.Options.Wait && context.CompletionWaiter == nil
            waiter = context.CompletionWaiter ?? (if wait { SendDrainWait() } else { nil })
            let prepared = await queue.PrepareSendAsync(request, token).ConfigureAwait(false)
            while true {
                decision = await queue.AdmitSendAsync(position, generation -> generation == key.Generation && isCurrent(),
                    status -> Plan(prepared, context, status), drainer.TryPublishSteering,
                    messageId, context.Visible, submission, waiter, token)
                    .ConfigureAwait(false)
                guard let earlier = decision.RetryAfter else { break }
                await earlier.Task.WaitAsync(token).ConfigureAwait(false)
            }
        } catch (ObjectDisposedException) {
            if !isCurrent() { throw QueueCleared() }
            rethrow
        } finally {
            queue.FinishPreparation(position)
        }
        if decision.Route == SendRoute.Background { drainer.WakeAfterBackground(decision.Order) }
        else if decision.Route == SendRoute.Start && wait { drainer.StartSendInline(decision.Order) }
        else if decision.Route is SendRoute.Start or SendRoute.Queued {
            queue.WakeDrainer.Value.Invoke(QueueWake.Admission, decision.Order)
        }
        if wait { await drainer.WaitForSendAsync(waiter!!, token).ConfigureAwait(false) }
        return messageId
    }

    private func Plan(prepared ValidatedSend, context SendAdmissionOptions, status SendQueueStatus) SendPlan {
        let request = SendRequests.Normalize(prepared, mode(), context.Visible)
        if context.BackgroundCompletion && (context.DeferInitialProcessing || drainer.HasBackground) {
            return SendPlan(SendRoute.Background, request)
        }
        if context.DeferInitialProcessing || status.Compacting { return SendPlan(SendRoute.Deferred, request) }
        let busy = status.Reserved || drainer.IsProcessing || status.QueuedOrPaused
        let route = if busy { SendRoute.Queued } else { SendRoute.Start }
        if supportsSteering && request.Options.Mode == SendMode.Immediate {
            if let consumer = drainer.SteeringConsumer { return SendPlan(SendRoute.Queued, request, SteeringConsumer: consumer) }
        }
        return SendPlan(route, request)
    }

    shared {
        internal func QueueCleared() StructuredRequestException ->
            StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.RequestCancelled,
                "Send admission cancelled because the session queue was cleared.", nil))
    }
}
