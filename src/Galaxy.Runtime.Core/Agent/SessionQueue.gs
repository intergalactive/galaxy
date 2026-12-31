package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal enum FifoKind { Message, Messages, Command, ModelChange, ResumePending }
internal enum FifoDelivery { Idle, Queued }
internal enum ImmediateClass { Visible, Hidden, Passive, Memory }
internal enum ImmediateDelivery { Steering }
internal enum QueuePause { ManualCompaction, Rewind, Suspend, Sandbox, Budget, RateLimit }

internal data class QueuedBatchMessage(MessageId string, Options SendMessageOptions)

internal sealed class FifoItem {
    internal let Order int64
    internal let Kind FifoKind

    private init(order int64, kind FifoKind) {
        Order = order
        Kind = kind
    }

    internal class Message(order int64, messageId string, paramsJson JsonElement, displayText string, visible bool,
                           delivery FifoDelivery?, lifecycleTurnId string?) : FifoItem(order, FifoKind.Message) {
        internal let MessageId string = messageId
        internal let ParamsJson JsonElement = paramsJson
        internal let DisplayText string = displayText
        internal let Visible bool = visible
        internal let Delivery FifoDelivery? = delivery
        internal let LifecycleTurnId string? = lifecycleTurnId
    }

    internal class Messages(order int64, messages ImmutableArray[QueuedBatchMessage], options SendTurnOptions)
        : FifoItem(order, FifoKind.Messages) {
        internal let Items ImmutableArray[QueuedBatchMessage] = messages
        internal let TurnRequestHeaders ImmutableDictionary[string, string]? = options.RequestHeaders
        internal let TurnResponseFormat JsonElement? = options.ResponseFormat
        internal let TurnReasoningEffort CatalogEffort? = options.ReasoningEffort
        internal let TurnAgentMode SendAgentMode? = options.AgentMode
        internal let TurnTraceparent string? = options.Traceparent
        internal let TurnTracestate string? = options.Tracestate
        internal let TurnClientTurnId string? = options.ClientTurnId
        internal prop Primary QueuedBatchMessage? -> if Items.IsEmpty { nil } else { Items[Items.Length - 1] }
        internal prop Preceding ImmutableArray[QueuedBatchMessage] ->
            if Items.IsEmpty { Items } else { Items.Slice(0, Items.Length - 1) }
        internal prop IsContinuation bool -> Items.IsEmpty
    }

    internal class Command(order int64, command string, displayText string? = nil, lifecycleCommandId string? = nil)
        : FifoItem(order, FifoKind.Command) {
        internal let CommandLine string = command
        internal let DisplayText string? = displayText
        internal let LifecycleCommandId string? = lifecycleCommandId
    }

    internal class ModelChange(order int64, model string, providerId string? = nil, reasoningEffort CatalogEffort? = nil,
                               reasoningSummary ReasoningSummary? = nil, contextTier string? = nil,
                               verbosity ReasoningVerbosity? = nil, planBaseChange bool = false,
                               planTransitionChange bool = false, userSelection bool = false,
                               preflightOnDrain bool = false, preserveContextTier bool = false)
        : FifoItem(order, FifoKind.ModelChange) {
        internal let Model string = model
        internal let ProviderId string? = providerId
        internal let ReasoningEffort CatalogEffort? = reasoningEffort
        internal let ReasoningSummary ReasoningSummary? = reasoningSummary
        internal let ContextTier string? = contextTier
        internal let Verbosity ReasoningVerbosity? = verbosity
        internal let PlanBaseChange bool = planBaseChange
        internal let PlanTransitionChange bool = planTransitionChange
        internal let UserSelection bool = userSelection
        internal let PreflightOnDrain bool = preflightOnDrain
        internal let PreserveContextTier bool = preserveContextTier
    }

    internal class ResumePending(order int64, lifecycleTurnId string? = nil) : FifoItem(order, FifoKind.ResumePending) {
        internal let LifecycleTurnId string? = lifecycleTurnId
    }
}

internal data class FifoWork(Item FifoItem, TurnOptions SendTurnOptions? = nil, Submission SendSubmission? = nil,
                             Waiter SendDrainWait? = nil, BackgroundDeferred bool = false,
                             SetupToken CancellationToken = default(CancellationToken), Notification bool = false)
internal data struct FifoStart(Work FifoWork? = nil, PauseBlocked bool = false)
internal data class ImmediateEntry(Order int64, MessageId string, Options ValidatedSend,
    Class ImmediateClass, Delivery ImmediateDelivery?, Interrupt bool, WaitForNextTurn bool,
    Traceparent string?, Tracestate string?, SendNow bool, SendAdmissionId string?,
    Submission SendSubmission? = nil, Waiter SendDrainWait? = nil)
internal data class PendingQueueSnapshot(Items []FifoWork, Immediate []ImmediateEntry, LastOrder int64,
                                         InFlight []ImmediateEntry)
internal data class SendAdmissionFence(RegistryGeneration uint64, MessageAdmissionGeneration int64)
internal data class FifoPosition(Fence SendAdmissionFence, Ready TaskCompletionSource)
internal data class FullQueueClear(Generation int64, ThroughOrder int64)
internal data class SendQueueStatus(Reserved bool, Compacting bool, QueuedOrPaused bool)
internal enum QueueWake { Admission, Resume, IdleCheck, ResumeFifo }

// The session event writer guards both lanes and their publication order.
internal sealed class SessionQueue(events SessionEventCore, stateLock RecursiveReadWriteLock,
                                   sessionName Func[string, string?]? = nil,
                                   filesForPath Func[string, IWorkspaceFiles]? = nil) {
    private data class Removal(Count int32, LastOrder int64, NeedsIdleCheck bool = false)
    private let fifo LinkedList[FifoWork] = LinkedList[FifoWork]()
    private let immediate LinkedList[ImmediateEntry] = LinkedList[ImmediateEntry]()
    private let inFlight List[ImmediateEntry] = List[ImmediateEntry]()
    private let pauses HashSet[QueuePause] = HashSet[QueuePause]()
    private let admissionGate object = Object()
    private let preparing LinkedList[FifoPosition] = LinkedList[FifoPosition]()
    private var lastOrder int64
    private var runningOrder int64?
    private var runningGeneration int64
    private var restoreAfter LinkedListNode[FifoWork]?
    private var paused int32
    private var fullClear FullQueueClear = FullQueueClear(0L, 0L)
    internal let WakeDrainer SetOnce[Action[QueueWake, int64]] = SetOnce[Action[QueueWake, int64]]()
    internal let ConsumingDrain SetOnce[Func[Task[Exception?]?]] = SetOnce[Func[Task[Exception?]?]]()
    internal prop IsPaused bool -> Volatile.Read(in paused) != 0
    internal prop LastFullClear FullQueueClear -> Volatile.Read(in fullClear)

    // The idle claim reads this while holding the event writer.
    internal prop HasIdleBlockingWork bool -> HasRunnableFifo || runningOrder != nil ||
        immediate.Any(entry -> entry.Class != ImmediateClass.Memory && !entry.WaitForNextTurn)

    private prop HasRunnableFifo bool -> fifo.Any(work -> !work.Notification)

    // Abort sees parked immediate items too; the idle claim intentionally does not.
    internal prop HasAbortableWork bool -> runningOrder != nil || HasAbortablePending
    internal prop HasReservedItem bool -> runningOrder != nil
    // The in-flight steering display is abortable too: abort clears it before the run unwinds.
    private prop HasAbortablePending bool -> HasRunnableFifo || inFlight.Count != 0 ||
        immediate.Any(entry -> entry.Class != ImmediateClass.Memory)

    internal func ClearForAbortLocked() bool {
        InvalidateAdmissions()
        let _ = pauses.Remove(QueuePause.RateLimit)
        rateLimitOwner = nil
        Volatile.Write(ref paused, pauses.Count)
        if !HasAbortablePending { return false }
        RemoveAbortablePendingLocked()
        return true
    }

    internal func ClearPendingForAbortAsync(token CancellationToken) Task[bool] ->
        events.ChangePendingMessagesAsync[bool](() -> if HasAbortablePending {
            PendingMessageChange[bool](true, RemoveAbortablePendingLocked)
        } else { PendingMessageChange[bool](false) }, token)

    private func RemoveAbortablePendingLocked() {
        var queued = fifo.First
        while queued != nil {
            let next = queued.Next
            if !queued.Value.Notification {
                queued.Value.Waiter?.Clear()
                fifo.Remove(queued)
            }
            queued = next
        }
        restoreAfter = nil
        inFlight.Clear()
        var node = immediate.First
        while node != nil {
            let next = node.Next
            if node.Value.Class != ImmediateClass.Memory {
                node.Value.Waiter?.Clear()
                immediate.Remove(node)
            }
            node = next
        }
    }

    internal func CaptureAdmissionFence(registryGeneration uint64) SendAdmissionFence ->
        SendAdmissionFence(registryGeneration, LastFullClear.Generation)

    internal func ReserveFifoPosition(registryGeneration uint64 = 0UL, fence SendAdmissionFence? = nil)
                                     LinkedListNode[FifoPosition] {
        lock admissionGate {
            return preparing.AddLast(FifoPosition(fence ?? CaptureAdmissionFence(registryGeneration),
                TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)))
        }
    }

    private func EarlierPreparation(current LinkedListNode[FifoPosition]) TaskCompletionSource? {
        lock admissionGate {
            CheckAdmissionFence(current.Value.Fence)
            var node = preparing.First
            while node != nil && node != current {
                if node.Value.Fence.MessageAdmissionGeneration == current.Value.Fence.MessageAdmissionGeneration {
                    return node.Value.Ready
                }
                node = node.Next
            }
            return nil
        }
    }

    internal func FinishPreparation(position LinkedListNode[FifoPosition]) {
        lock admissionGate { preparing.Remove(position) }
        let _ = position.Value.Ready.TrySetResult()
    }

    private func CheckAdmissionFence(fence SendAdmissionFence) {
        if fence.MessageAdmissionGeneration != LastFullClear.Generation { throw SessionSendAdmission.QueueCleared() }
    }

    internal func PrepareSendAsync(request ValidatedSend, token CancellationToken) Task[ValidatedSend] ->
        SendRequests.PrepareAttachmentsAsync(request, sessionName, filesForPath, token)

    internal var BeforeSteeringCommitForTest Action? = nil
    internal var WaitingForEarlierPreparationForTest Action? = nil

    internal func AdmitSendAsync(position LinkedListNode[FifoPosition], isCurrent Func[uint64, bool],
                                 plan Func[SendQueueStatus, SendPlan], publishSteering Func[Task, Action, bool],
                                 messageId string, visible bool,
                                 submission SendSubmission?, waiter SendDrainWait?, token CancellationToken) Task[SendDecision] ->
        events.ChangePendingMessagesAsync[SendDecision](() -> {
            let fence = position.Value.Fence
            if !isCurrent(fence.RegistryGeneration) { throw SessionSendAdmission.QueueCleared() }
            CheckAdmissionFence(fence)
            let planned = plan(SendQueueStatus(runningOrder != nil, pauses.Contains(QueuePause.ManualCompaction),
                HasRunnableFifo || pauses.Count != 0))
            let route = planned.Route
            let request = planned.Request
            let consumer = planned.SteeringConsumer
            if consumer == nil {
                if let earlier = EarlierPreparation(position) {
                    WaitingForEarlierPreparationForTest?.Invoke()
                    return PendingMessageChange[SendDecision](SendDecision(route, 0L, earlier))
                }
            }
            let order = NextOrder()
            let decision = SendDecision(route, order)
            let steering = if consumer != nil {
                ImmediateEntry(order, messageId, request,
                    if visible { ImmediateClass.Visible } else { ImmediateClass.Hidden },
                    ImmediateDelivery.Steering, false, false, request.Options.Traceparent,
                    request.Options.Tracestate, false, nil, submission, waiter)
            } else { nil }
            let background = route == SendRoute.Background
            let delivery = if route == SendRoute.Start { FifoDelivery.Idle } else { FifoDelivery.Queued }
            let item = FifoItem.Message(order, messageId, request.ParamsJson, request.Message.DisplayText, visible, delivery, nil)
            let work = FifoWork(item, request.Options, submission, waiter, background)
            return PendingMessageChange[SendDecision](decision, SuppressPreview: background, TryApply: () -> {
                if consumer != nil {
                    BeforeSteeringCommitForTest?.Invoke()
                    if publishSteering(consumer, () -> AppendImmediate(steering!!)) {
                        decision.Route = SendRoute.Steering
                        return true
                    }
                    // A lost steering claim can use FIFO only if its predecessor has published.
                    decision.RetryAfter = EarlierPreparation(position)
                    if decision.RetryAfter != nil { return false }
                }
                AppendFifo(work, request.Options.Prepend)
                return true
            })
        }, token)

    internal async func EnqueueMessageAsync(request ValidatedSend, token CancellationToken = default(CancellationToken),
                                      messageId string? = nil, visible bool = true, delivery FifoDelivery? = nil,
                                      lifecycleTurnId string? = nil) Task[FifoItem.Message] {
        let position = ReserveFifoPosition()
        try {
            let admitted = await PrepareSendAsync(request, token).ConfigureAwait(false)
            return await AppendFifoAsync[FifoItem.Message](order -> FifoItem.Message(order, messageId ?? SessionId.Mint(),
                admitted.ParamsJson, admitted.Message.DisplayText, visible, delivery, lifecycleTurnId),
                request.Options.Prepend, token, request.Options, position).ConfigureAwait(false)
        } finally { FinishPreparation(position) }
    }

    internal async func EnqueueMessagesAsync(request ValidatedSendBatch, token CancellationToken = default(CancellationToken),
                                             waiter SendDrainWait? = nil, fence SendAdmissionFence? = nil,
                                             isCurrent Func[uint64, bool]? = nil)
                                      Task[FifoItem.Messages] {
        let position = ReserveFifoPosition(fence: fence)
        try {
            let items = ImmutableArray.CreateBuilder[QueuedBatchMessage](request.Messages.Length)
            for item in request.Messages {
                let message = await SendRequests.PrepareAttachmentsAsync(item, sessionName, filesForPath, token).ConfigureAwait(false)
                items.Add(QueuedBatchMessage(SessionId.Mint(), message))
            }
            let messages = items.MoveToImmutable()
            let options = request.Options
            return await AppendFifoAsync[FifoItem.Messages](order -> FifoItem.Messages(order, messages, options),
                options.Prepend, token, position: position, waiter: waiter, isCurrent: isCurrent).ConfigureAwait(false)
        } finally { FinishPreparation(position) }
    }

    internal func EnqueueResumePendingAsync(lifecycleTurnId string? = nil, prepend bool = false,
                                            token CancellationToken = default(CancellationToken)) Task[FifoItem.ResumePending] ->
        AppendFifoAsync[FifoItem.ResumePending](order -> FifoItem.ResumePending(order, lifecycleTurnId), prepend, token)

    private async func AppendFifoAsync[T FifoItem](create Func[int64, T], prepend bool, token CancellationToken,
                                                  options SendTurnOptions? = nil,
                                                  position LinkedListNode[FifoPosition]? = nil,
                                                  waiter SendDrainWait? = nil,
                                                  isCurrent Func[uint64, bool]? = nil) Task[T] {
        if position != nil {
            while let earlier = EarlierPreparation(position) { await earlier.Task.WaitAsync(token).ConfigureAwait(false) }
        }
        let item = await events.ChangePendingMessagesAsync[T](() -> {
            if position != nil {
                if isCurrent?.Invoke(position.Value.Fence.RegistryGeneration) == false {
                    throw SessionSendAdmission.QueueCleared()
                }
                CheckAdmissionFence(position.Value.Fence)
            }
            let item = create(NextOrder())
            let work = FifoWork(item, options, Waiter: waiter)
            return PendingMessageChange[T](item, () -> AppendFifo(work, prepend))
        }, token).ConfigureAwait(false)
        if WakeDrainer.TryGet(out let wake) { wake(QueueWake.Admission, item.Order) }
        return item
    }

    private func AppendFifo(work FifoWork, prepend bool) {
        if prepend {
            let node = fifo.AddFirst(work)
            if runningOrder != nil && restoreAfter == nil { restoreAfter = node }
        } else { let _ = fifo.AddLast(work) }
        lastOrder = work.Item.Order
    }

    internal async func EnqueueImmediateAsync(request ValidatedSend, entryClass ImmediateClass,
                                        token CancellationToken = default(CancellationToken),
                                        delivery ImmediateDelivery? = ImmediateDelivery.Steering,
                                        waitForNextTurn bool = false, sendNow bool = false,
                                        sendAdmissionId string? = nil, messageId string? = nil) Task[ImmediateEntry] {
        let admitted = await PrepareSendAsync(request, token).ConfigureAwait(false)
        return await events.ChangePendingMessagesAsync[ImmediateEntry](() -> {
            let entry = ImmediateEntry(NextOrder(), messageId ?? SessionId.Mint(), admitted, entryClass,
                delivery, request.Options.Mode == SendMode.Interrupt, waitForNextTurn, request.Options.Traceparent,
                request.Options.Tracestate, sendNow, sendAdmissionId)
            return PendingMessageChange[ImmediateEntry](entry, () -> AppendImmediate(entry))
        }, token).ConfigureAwait(false)
    }

    private func AppendImmediate(entry ImmediateEntry) {
        let _ = immediate.AddLast(entry)
        lastOrder = entry.Order
    }

    internal func TryStartFifoItemAsync(token CancellationToken = default(CancellationToken),
                                       canPop Func[FifoWork, bool]? = nil, canReserve Func[bool]? = nil) Task[FifoStart] ->
        events.ChangePendingMessagesAsync[FifoStart](() -> {
            if pauses.Count != 0 { return PendingMessageChange[FifoStart](FifoStart(PauseBlocked: true)) }
            if runningOrder != nil { return PendingMessageChange[FifoStart](FifoStart()) }
            var next = fifo.First
            while next != nil && canPop?.Invoke(next.Value) == false { next = next.Next }
            if canReserve?.Invoke() == false || next == nil { return PendingMessageChange[FifoStart](FifoStart()) }
            let node = next
            let work = node.Value
            return PendingMessageChange[FifoStart](FifoStart(work), () -> {
                restoreAfter = node.Previous
                fifo.Remove(node)
                runningOrder = work.Item.Order
                runningGeneration = fullClear.Generation
            })
        }, token)

    internal func FinishFifoItemAsync(order int64) Task[bool] ->
        events.ChangePendingMessagesAsync[bool](() -> {
            if runningOrder != order { return PendingMessageChange[bool](false) }
            runningOrder = nil
            restoreAfter = nil
            return PendingMessageChange[bool](true)
        }, CancellationToken.None)

    internal func RestoreFifoItemAsync(work FifoWork) Task[bool] ->
        events.ChangePendingMessagesAsync[bool](() -> {
            if runningOrder != work.Item.Order { return PendingMessageChange[bool](false) }
            if runningGeneration != fullClear.Generation {
                work.Waiter?.Clear()
                return PendingMessageChange[bool](false)
            }
            return PendingMessageChange[bool](true, () -> {
                if let previous = restoreAfter { let _ = fifo.AddAfter(previous, work) }
                else { let _ = fifo.AddFirst(work) }
                runningOrder = nil
                restoreAfter = nil
            })
        }, CancellationToken.None)

    internal async func SetPauseAsync(reason QueuePause, paused bool,
                                    token CancellationToken = default(CancellationToken)) Task[bool] {
        let changed = await events.ChangePendingMessagesAsync[bool](() -> {
            let changed = if paused { pauses.Add(reason) } else { pauses.Remove(reason) }
            if reason == QueuePause.RateLimit && !paused { rateLimitOwner = nil }
            Volatile.Write(ref this.paused, pauses.Count)
            return PendingMessageChange[bool](changed)
        }, token).ConfigureAwait(false)
        if changed && !paused && !IsPaused && WakeDrainer.TryGet(out let wake) {
            wake(if reason == QueuePause.RateLimit { QueueWake.ResumeFifo } else { QueueWake.Resume }, 0L)
        }
        return changed
    }

    private var rateLimitOwner object?

    internal func PauseForRateLimitAsync(abortPause CancellationToken, token CancellationToken) Task[object?] ->
        events.ChangePendingMessagesAsync[object?](() -> {
            if abortPause.IsCancellationRequested || !HasRunnableFifo || !pauses.Add(QueuePause.RateLimit) {
                return PendingMessageChange[object?](nil)
            }
            let owner = Object()
            rateLimitOwner = owner
            Volatile.Write(ref paused, pauses.Count)
            return PendingMessageChange[object?](owner)
        }, token)

    internal func PublishRateLimitPauseAsync(owner object, token CancellationToken) Task[RecordedSessionEvent?] {
        let notice = SessionInfoEventBuilder(SessionInfoType(SessionInfoType.RateLimitPause),
            "Queued work is paused because the model provider is rate limiting requests.")
        return events.TryEmitClaimedAsync(EventEmission(notice.EventType, notice.BuildRawData(),
            if notice.IsAlwaysEphemeral { true } else { nil }),
            () -> object.ReferenceEquals(rateLimitOwner, owner), token)
    }

    internal async func ReleaseRateLimitPauseAsync(owner object, token CancellationToken) Task {
        let released = await events.ChangePendingMessagesAsync[bool](() -> {
            if !object.ReferenceEquals(rateLimitOwner, owner) { return PendingMessageChange[bool](false) }
            rateLimitOwner = nil
            let changed = pauses.Remove(QueuePause.RateLimit)
            Volatile.Write(ref paused, pauses.Count)
            return PendingMessageChange[bool](changed)
        }, token).ConfigureAwait(false)
        if released && !IsPaused && WakeDrainer.TryGet(out let wake) { wake(QueueWake.ResumeFifo, 0L) }
    }

    internal func ClearThroughAsync(order int64, token CancellationToken = default(CancellationToken)) Task[int32] ->
        RemoveAndWakeAsync(candidate -> candidate <= order, token)

    internal func RemoveAsync(order int64, token CancellationToken = default(CancellationToken)) Task[int32] ->
        RemoveAndWakeAsync(candidate -> candidate == order, token)

    internal func ClearAllAsync(token CancellationToken = default(CancellationToken)) Task[int32] ->
        RemoveAndWakeAsync(_ -> true, token, invalidateAdmissions: true)

    internal async func ClearForStopAsync(order int64, token CancellationToken) Task[int64] {
        let removal = await RemoveMatchingAsync(candidate -> candidate <= order, token,
            invalidateAdmissions: order == int64.MaxValue).ConfigureAwait(false)
        return removal.LastOrder
    }

    private async func RemoveAndWakeAsync(matches Func[int64, bool], token CancellationToken,
                                         invalidateAdmissions bool = false) Task[int32] {
        let removal = await RemoveMatchingAsync(matches, token, invalidateAdmissions).ConfigureAwait(false)
        if removal.NeedsIdleCheck && WakeDrainer.TryGet(out let wake) { wake(QueueWake.IdleCheck, 0L) }
        return removal.Count
    }

    private func RemoveMatchingAsync(matches Func[int64, bool], token CancellationToken,
                                     invalidateAdmissions bool) Task[Removal] ->
        events.ChangePendingMessagesAsync[Removal](() -> {
            let queued = MatchingNodes(fifo, work -> matches(work.Item.Order))
            let steering = MatchingNodes(immediate, entry -> matches(entry.Order))
            let count = queued.Count + steering.Count
            if count == 0 {
                if invalidateAdmissions { InvalidateAdmissions() }
                return PendingMessageChange[Removal](Removal(0, lastOrder))
            }
            let needsIdleCheck = HasIdleBlockingWork && runningOrder == nil &&
                fifo.All(work -> work.Notification || matches(work.Item.Order)) &&
                immediate.All(entry -> entry.Class == ImmediateClass.Memory || entry.WaitForNextTurn || matches(entry.Order))
            return PendingMessageChange[Removal](Removal(count, lastOrder, needsIdleCheck), () -> {
                if invalidateAdmissions { InvalidateAdmissions() }
                for node in queued {
                    if Object.ReferenceEquals(node, restoreAfter) { restoreAfter = node.Previous }
                    fifo.Remove(node)
                    node.Value.Waiter?.Clear()
                }
                for node in steering {
                    immediate.Remove(node)
                    node.Value.Waiter?.Clear()
                }
            })
        }, token)

    private func InvalidateAdmissions() {
        lock admissionGate {
            Volatile.Write(ref fullClear, FullQueueClear(fullClear.Generation + 1L, lastOrder))
            for position in preparing { let _ = position.Ready.TrySetResult() }
        }
    }

    internal func TakeReadyImmediateAsync(token CancellationToken = default(CancellationToken)) Task[[]ImmediateEntry] ->
        events.ChangePendingMessagesAsync[[]ImmediateEntry](() -> {
            let ready = MatchingNodes(immediate, entry -> entry.Class != ImmediateClass.Memory && !entry.WaitForNextTurn)
            if ready.Count == 0 { return PendingMessageChange[[]ImmediateEntry](Array.Empty[ImmediateEntry]()) }
            let entries = ready.Select(node -> node.Value).ToArray()
            return PendingMessageChange[[]ImmediateEntry](entries, () -> {
                let reservation = if ConsumingDrain.TryGet(out let active) { active() } else { nil }
                for node in ready {
                    immediate.Remove(node)
                    node.Value.Waiter?.Finish(reservation)
                }
            })
        }, token)

    // Stage 5 of the pre-request chain: consumed user steering moves to the in-flight display.
    internal func TakeSteeringAsync(token CancellationToken = default(CancellationToken)) Task[[]ImmediateEntry] ->
        events.ChangePendingMessagesAsync[[]ImmediateEntry](() -> {
            let ready = MatchingNodes(immediate, IsUserSteering)
            if ready.Count == 0 { return PendingMessageChange[[]ImmediateEntry](Array.Empty[ImmediateEntry]()) }
            let entries = ready.Select(node -> node.Value).ToArray()
            return PendingMessageChange[[]ImmediateEntry](entries, () -> {
                let reservation = if ConsumingDrain.TryGet(out let active) { active() } else { nil }
                for node in ready {
                    immediate.Remove(node)
                    inFlight.Add(node.Value)
                    node.Value.Waiter?.Finish(reservation)
                }
            })
        }, token)

    internal func ClearInFlightSteeringAsync(token CancellationToken = default(CancellationToken)) Task[bool] ->
        events.ChangePendingMessagesAsync[bool](() -> if inFlight.Count == 0 { PendingMessageChange[bool](false) }
            else { PendingMessageChange[bool](true, () -> inFlight.Clear()) }, token)

    // Late steering: user entries go to the FIFO front in lane order; system entries queue behind other work.
    internal func SalvageSteeringAsync(token CancellationToken = default(CancellationToken)) Task[int64?] ->
        events.ChangePendingMessagesAsync[int64?](() -> {
            let candidates = MatchingNodes(immediate, entry -> entry.Delivery == ImmediateDelivery.Steering &&
                entry.Class is (ImmediateClass.Visible or ImmediateClass.Hidden) && !entry.WaitForNextTurn)
            if candidates.Count == 0 && inFlight.Count == 0 { return PendingMessageChange[int64?](nil) }
            let salvaged = candidates.OrderByDescending(node -> node.Value.SendNow && !IsSystemSourced(node.Value)).ToArray()
            let first = (salvaged.FirstOrDefault(node -> !IsSystemSourced(node.Value)) ?? salvaged.FirstOrDefault())?.Value.Order
            return PendingMessageChange[int64?](first, () -> {
                var anchor LinkedListNode[FifoWork]? = nil
                for node in salvaged {
                    immediate.Remove(node)
                    let work = SalvagedWork(node.Value)
                    if IsSystemSourced(node.Value) { let _ = fifo.AddLast(work) }
                    else { anchor = if anchor == nil { fifo.AddFirst(work) } else { fifo.AddAfter(anchor, work) } }
                }
                if anchor != nil && runningOrder != nil && restoreAfter == nil { restoreAfter = anchor }
                inFlight.Clear()
            })
        }, token)

    private func SalvagedWork(entry ImmediateEntry) FifoWork {
        let request = entry.Options
        let notification = IsSystemSourced(entry)
        let item = FifoItem.Message(entry.Order, entry.MessageId, request.ParamsJson, request.Message.DisplayText,
            !notification, FifoDelivery.Queued, nil)
        return FifoWork(item, request.Options, entry.Submission, entry.Waiter, Notification: notification)
    }

    private func IsUserSteering(entry ImmediateEntry) bool ->
        entry.Delivery == ImmediateDelivery.Steering && entry.Class == ImmediateClass.Visible && !entry.WaitForNextTurn &&
            !IsSystemSourced(entry)

    private func IsSystemSourced(entry ImmediateEntry) bool ->
        entry.Class == ImmediateClass.Hidden || entry.Options.Message.Source == "system"

    // Called at the idle commit with the queue write lock held.
    internal func SettleParkedNotificationWaits(reservation Task[Exception?]?) {
        var node = fifo.First
        while node != nil {
            let work = node.Value
            if work.Notification && work.Waiter != nil {
                work.Waiter.Finish(reservation)
                events.RemoveMessageWatch((work.Item as FifoItem.Message)!!.MessageId)
                node.Value = work with { Waiter = nil }
            }
            node = node.Next
        }
    }

    internal async func SnapshotAsync(token CancellationToken = default(CancellationToken)) Task[PendingQueueSnapshot] {
        using let owner = LockOwnerScope.Enter()
        using let held = await stateLock.AcquireReadAsync(token).ConfigureAwait(false)
        return PendingQueueSnapshot(fifo.ToArray(), immediate.ToArray(), lastOrder, inFlight.ToArray())
    }

    internal async func HasIdleBlockingWorkAsync(token CancellationToken) Task[bool] {
        using let owner = LockOwnerScope.Enter()
        using let held = await stateLock.AcquireReadAsync(token).ConfigureAwait(false)
        return HasIdleBlockingWork
    }

    internal async func HasQueuedFifoAsync(token CancellationToken) Task[bool] {
        using let owner = LockOwnerScope.Enter()
        using let held = await stateLock.AcquireReadAsync(token).ConfigureAwait(false)
        return HasRunnableFifo
    }

    private func NextOrder() int64 {
        if lastOrder == int64.MaxValue { throw OverflowException("Session queue order exhausted.") }
        return lastOrder + 1L
    }

    private func MatchingNodes[T](lane LinkedList[T], matches Func[T, bool]) List[LinkedListNode[T]] {
        let nodes = List[LinkedListNode[T]]()
        var node = lane.First
        while node != nil {
            if matches(node.Value) { nodes.Add(node) }
            node = node.Next
        }
        return nodes
    }
}
