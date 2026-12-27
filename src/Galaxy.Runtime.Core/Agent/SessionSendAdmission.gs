package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class SendAdmissionOptions(MessageId string? = nil, Visible bool = true, OwningHost bool = false,
                                          DeferInitialProcessing bool = false, BackgroundCompletion bool = false,
                                          Experimental bool = false)
internal data class SendSubmission(StartedTimestamp int64)
internal data class SendDrainReceipt(Reservation Task[Exception?]?, Failure Exception? = nil)

internal sealed class SendDrainWait {
    private let completion TaskCompletionSource[SendDrainReceipt] =
        TaskCompletionSource[SendDrainReceipt](TaskCreationOptions.RunContinuationsAsynchronously)
    internal func WaitUntilConsumedAsync(token CancellationToken) Task[SendDrainReceipt] ->
        completion.Task.WaitAsync(token)

    internal func Finish(reservation Task[Exception?]?, failure Exception? = nil) {
        let _ = completion.TrySetResult(SendDrainReceipt(reservation, failure))
    }

    internal func Clear() -> Finish(nil, SessionSendAdmission.QueueCleared())
}

internal enum SendRoute { Deferred, Background, Steering, Queued, Start }
internal data class SendPlan(Route SendRoute, Request ValidatedSend, Preparation TaskCompletionSource? = nil,
                             SteeringConsumer Task? = nil)
internal sealed class SendDecision(route SendRoute, order int64 = 0L, preparation TaskCompletionSource? = nil) {
    internal var Route SendRoute = route
    internal let Order int64 = order
    internal let Preparation TaskCompletionSource? = preparation
}

internal sealed class SessionSendAdmission(key RegistryKey, queue SessionQueue, drainer SessionQueueDrainer,
    isCurrent Func[bool], mode Func[SessionMode], clock TimeProvider) {
    private let gate object = Object()
    private let preparing LinkedList[TaskCompletionSource] = LinkedList[TaskCompletionSource]()

    internal async func SendAsync(args JsonElement, token CancellationToken = default(CancellationToken),
                                 options SendAdmissionOptions? = nil) Task[string] {
        let fence = queue.CaptureAdmissionFence(key.Generation)
        let context = options ?? SendAdmissionOptions()
        let preparation = BeginPreparation()
        var waiter SendDrainWait? = nil
        var messageId = ""
        var decision SendDecision
        try {
            let request = SendRequests.ReadBoundSingle(args, key.Id, context.OwningHost, context.Experimental)
            messageId = context.MessageId ?? SessionId.Mint()
            let submission = if context.Visible && (request.Message.Source == nil || request.Message.Source == "user") {
                SendSubmission(clock.GetTimestamp())
            } else { nil }
            waiter = if request.Options.Wait { SendDrainWait() } else { nil }
            let prepared = await queue.PrepareSendAsync(request, token).ConfigureAwait(false)
            while true {
                let admission = queue.AdmitSendAsync(fence, generation -> generation == key.Generation && isCurrent(),
                    status -> Plan(prepared, context, status, preparation), messageId, context.Visible, submission,
                    waiter, token)
                decision = await admission.ConfigureAwait(false)
                if let earlier = decision.Preparation {
                    let ready = earlier.Task.WaitAsync(token)
                    await ready.ConfigureAwait(false)
                    continue
                }
                break
            }
        } catch (ObjectDisposedException) {
            if !isCurrent() { throw QueueCleared() }
            rethrow
        } finally {
            FinishPreparation(preparation)
        }
        if decision.Route == SendRoute.Background { drainer.WakeAfterBackground(decision.Order) }
        else if decision.Route == SendRoute.Start && waiter != nil { drainer.StartSendInline(decision.Order) }
        else if decision.Route is SendRoute.Start or SendRoute.Queued {
            queue.WakeDrainer.Value.Invoke(QueueWake.Admission, decision.Order)
        }
        if waiter != nil { await drainer.WaitForSendAsync(waiter, token).ConfigureAwait(false) }
        return messageId
    }

    private func Plan(prepared ValidatedSend, context SendAdmissionOptions, status SendQueueStatus,
                      preparation LinkedListNode[TaskCompletionSource]) SendPlan {
        let request = SendRequests.Normalize(prepared, mode(), context.Visible)
        if context.BackgroundCompletion && (context.DeferInitialProcessing || drainer.HasBackground) {
            return SendPlan(SendRoute.Background, request)
        }
        if context.DeferInitialProcessing || status.Compacting { return SendPlan(SendRoute.Deferred, request) }
        let busy = status.Reserved || drainer.IsProcessing || status.QueuedOrPaused
        let route = if busy { SendRoute.Queued } else { SendRoute.Start }
        if request.Options.Mode == SendMode.Immediate {
            if let consumer = drainer.SteeringConsumer { return SendPlan(SendRoute.Queued, request, SteeringConsumer: consumer) }
            if let earlier = EarlierPreparation(preparation) { return SendPlan(route, request, earlier) }
        }
        return SendPlan(route, request)
    }

    private func BeginPreparation() LinkedListNode[TaskCompletionSource] {
        lock gate {
            return preparing.AddLast(TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously))
        }
    }

    private func EarlierPreparation(current LinkedListNode[TaskCompletionSource]) TaskCompletionSource? {
        lock gate { return if current.Previous != nil { preparing.First!!.Value } else { nil } }
    }

    private func FinishPreparation(preparation LinkedListNode[TaskCompletionSource]) {
        lock gate { preparing.Remove(preparation) }
        preparation.Value.SetResult()
    }

    shared {
        internal func QueueCleared() StructuredRequestException ->
            StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.RequestCancelled,
                "Send admission cancelled because the session queue was cleared.", nil))
    }
}
