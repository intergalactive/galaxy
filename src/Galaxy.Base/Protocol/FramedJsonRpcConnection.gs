package Galaxy.Base.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Strings
import System
import System.Buffers
import System.IO.Pipelines
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Runtime.Core")

public class InboundJsonRpcMessage : IDisposable {
    private var message JsonRpcMessage?
    private let lease IDisposable?
    private let onFinished Action?
    private let replyWriter OutboundFrameWriter?
    private var releaseReply Action?

    public prop Classification JsonRpcClassification

    internal init(classification JsonRpcClassification, message JsonRpcMessage, lease IDisposable?,
        onFinished Action?, replyWriter OutboundFrameWriter?, releaseReply Action?) {
        Classification = classification
        this.message = message
        this.lease = lease
        this.onFinished = onFinished
        this.replyWriter = replyWriter
        this.releaseReply = releaseReply
    }

    // Send an encoded response for this dispatch, not another request with the same ID.
    public func TryReply(body ReadOnlyMemory[uint8]) bool ->
        replyWriter?.TryEnqueueReply(body, this, nil) ?? false

    internal prop HasPendingReply bool -> Volatile.Read[Action?](in releaseReply) != nil

    internal func SettleReply() {
        Interlocked.Exchange[Action?](ref releaseReply, nil)?.Invoke()
    }

    public func Dispose() {
        if let owned = Interlocked.Exchange[JsonRpcMessage?](ref message, nil) {
            try { owned.Dispose() }
            finally {
                lease?.Dispose()
                SettleReply()
                onFinished?.Invoke()
            }
        }
    }
}

public class FramedJsonRpcConnection {
    private data class RefusalEnvelope(Prefix ReadOnlyMemory[uint8], Suffix ReadOnlyMemory[uint8])
    private data struct DecodedRejection(Kind EnvelopeKind, Id JsonRpcIdToken, Limit FatalLimit?)
    private enum ReadAction {
        ContinueReading;
        Reject(Rejection DecodedRejection);
        UnsupportedEncoding;
        Fault(Message string);
        Eof;
        Stop
    }

    shared {
        internal const DuplicateInFlightMessage string = "Duplicate in-flight request id"
        private let refusalEnvelope RefusalEnvelope = CreateRefusalEnvelope(RetainedBytesBudget.RejectionCode,
            RetainedBytesBudget.RejectionMessage)
        private let duplicateEnvelope RefusalEnvelope = CreateRefusalEnvelope(JsonRpcClassifier.InvalidRequestCode,
            DuplicateInFlightMessage)

        private func CreateRefusalEnvelope(code int32, message string) RefusalEnvelope {
            let buffer = ArrayBufferWriter[uint8]()
            using let json = Utf8JsonWriter(buffer)
            WriteErrorStart(json)
            let start = int32(json.BytesCommitted) + json.BytesPending
            json.WriteNullValue()
            let end = int32(json.BytesCommitted) + json.BytesPending
            WriteErrorEnd(json, code, message)
            json.Flush()
            return RefusalEnvelope(buffer.WrittenMemory.Slice(0, start), buffer.WrittenMemory.Slice(end))
        }

        private func WriteErrorStart(json Utf8JsonWriter) {
            json.WriteStartObject()
            json.WriteString("jsonrpc", "2.0")
            json.WritePropertyName("id")
        }

        private func WriteErrorEnd(json Utf8JsonWriter, code int32, message string) {
            json.WriteStartObject("error")
            json.WriteNumber("code", code)
            json.WriteString("message", message)
            json.WriteEndObject()
            json.WriteEndObject()
        }

        private func DisposeAfterCancellation(source CancellationTokenSource, cancellation Task) {
            cancellation.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
                let _ = cancellation.Exception
                source.Dispose()
            })
        }
    }

    private let input PipeReader
    private let codec IFrameCodec
    private let sink IOutboundFrameSink
    private let tasks OwnedTaskScope
    private let timeProvider TimeProvider
    private let closeTransport Action
    private let admission ConnectionAdmission
    private var requestCancellation Task?
    private var fatalTeardown ConnectionTeardown?
    private var fatalCleanup Task?
    private var fatalFrame int32 // 0: none, 1: owed to the peer, 2: flushed.
    private let tryAcceptResponse Func[JsonRpcIdToken, bool]?
    private let drained TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var activeHandlers int32 = 1 // The reader holds one slot until request cancellation.
    private var trackNonRequests bool
    private let actionDispatchesDrained TaskCompletionSource =
        TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var activeActionDispatches int32 = 1 // The reader holds one slot until notification drain.
    private let repliesDrained TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var activeReplies int32 = 1 // The reader holds one slot until a fatal drain.
    private var writer OutboundFrameWriter?
    private var writerFailed int32
    private var started int32

    // The response hooks borrow the ID and are nonblocking.
    public init(input PipeReader, framing FramingKind, sink IOutboundFrameSink, tasks OwnedTaskScope,
                timeProvider TimeProvider, closeTransport Action, budget RetainedBytesBudget? = nil,
                tryAcceptResponse Func[JsonRpcIdToken, bool]? = nil,
                maxNdjsonLineBytes int32 = Limits.MaxNdjsonLineBytes,
                mayAcceptResponse Func[JsonRpcIdToken, bool]? = nil) {
        ArgumentNullException.ThrowIfNull(input)
        ArgumentNullException.ThrowIfNull(sink)
        ArgumentNullException.ThrowIfNull(tasks)
        ArgumentNullException.ThrowIfNull(timeProvider)
        ArgumentNullException.ThrowIfNull(closeTransport)
        if tryAcceptResponse == nil && mayAcceptResponse != nil {
            throw ArgumentException("A response probe requires a claim hook.", nameof(mayAcceptResponse))
        }
        this.input = input
        this.sink = sink
        this.tasks = tasks
        this.timeProvider = timeProvider
        this.closeTransport = closeTransport
        this.tryAcceptResponse = tryAcceptResponse
        admission = ConnectionAdmission(budget ?? RetainedBytesBudget(),
            tryAcceptResponse == nil ? _ -> false : mayAcceptResponse)
        codec = switch framing {
            case FramingKind.ContentLength: ContentLengthCodec(input, admission, Limits.MaxContentLengthBodyBytes)
            case FramingKind.Ndjson: NdjsonCodec(input, admission, maxNdjsonLineBytes)
            default: throw ArgumentOutOfRangeException(nameof(framing))
        }
    }

    // Unassociated sends do not settle a dispatch. Use the message's TryReply for that.
    public func TrySend(body ReadOnlyMemory[uint8]) bool ->
        Volatile.Read[OutboundFrameWriter?](in writer)?.TryEnqueue(body) ?? false

    // Reserve requests in the reader before processing any later cancellation.
    // Notifications, including cancellation, share the same serial worker.
    internal func RunDispatchedAsync(dispatch Action[InboundJsonRpcMessage, CancellationToken],
        acceptNotification Func[bool], prepare Func[Notification, Action?],
        notify Func[InboundJsonRpcMessage, CancellationToken, Task], onReady Action[OutboundFrameWriter],
        isDuplicate Func[JsonRpcIdToken, bool], onFatalClose Action, teardown ConnectionTeardown,
        cancellationToken CancellationToken) Task {
        let notifications = NotificationWorker(tasks, notify)
        return RunCoreAsync((message, token) -> {
            if let notification = message.Classification as Notification {
                if acceptNotification.Invoke() { notifications.Enqueue(message, prepare(notification)) }
                else { message.Dispose() }
            } else {
                dispatch.Invoke(message, token)
            }
        }, cancellationToken, notifications, onReady, isDuplicate, onFatalClose, teardown)
    }

    // The dispatcher owns each message and disposes it when its work finishes.
    // Without a notification worker, non-request disposal settles the notification drain.
    public func RunAsync(dispatch Action[InboundJsonRpcMessage], cancellationToken CancellationToken) Task {
        ArgumentNullException.ThrowIfNull(dispatch)
        return RunCoreAsync((message, _) -> dispatch(message), cancellationToken)
    }

    // Own asynchronous handlers and dispose their admission on every outcome.
    public func RunAsync(handler Func[InboundJsonRpcMessage, CancellationToken, Task], cancellationToken CancellationToken) Task {
        ArgumentNullException.ThrowIfNull(handler)
        let notifications = NotificationWorker(tasks, handler)
        return RunCoreAsync((message, token) -> {
            if let notification = message.Classification as Notification {
                if notification.Method == "$/cancelRequest" { notifications.DispatchBypass(message) }
                else { notifications.Enqueue(message) }
                return
            }
            let work Func[CancellationToken, Task] = handlerToken -> handler.Invoke(message, handlerToken)
            HandlerCompletion(message, tasks.Spawn(work, token)).ReleaseWhenComplete()
        }, cancellationToken, notifications)
    }

    private class NotificationWorker {
        private data class Work(Message InboundJsonRpcMessage, Before Action?)
        private let queue Channel[Work] = Channel.CreateUnbounded[Work]()
        private let tasks OwnedTaskScope
        private let handler Func[InboundJsonRpcMessage, CancellationToken, Task]
        private let stop CancellationTokenSource = CancellationTokenSource()
        private let bypassesDrained TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private var activeBypasses int32 = 1
        private var work OwnedTaskHandle?
        private var failure Exception?
        internal prop Failure Exception? -> Volatile.Read[Exception?](in failure)

        internal init(tasks OwnedTaskScope, handler Func[InboundJsonRpcMessage, CancellationToken, Task]) {
            this.tasks = tasks
            this.handler = handler
        }

        internal func Enqueue(message InboundJsonRpcMessage, before Action? = nil) {
            if work == nil { Start() }
            if !queue.Writer.TryWrite(Work(message, before)) { message.Dispose() }
        }

        internal func DispatchBypass(message InboundJsonRpcMessage) {
            let handle = SpawnHandler(Work(message, nil), stop.Token)
            Interlocked.Increment(ref activeBypasses)
            handle.Completion.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
                RecordFailure(handle)
                try { message.Dispose() }
                finally { FinishBypass() }
            })
        }

        private func FinishBypass() {
            if Interlocked.Decrement(ref activeBypasses) == 0 { bypassesDrained.SetResult() }
        }

        private func Start() {
            let worker = tasks.Spawn(RunAsync, stop.Token)
            work = worker
            let completion = worker.Completion
            if completion.IsCompleted {
                Discard()
            } else {
                completion.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(Discard)
            }
        }

        private async func RunAsync(token CancellationToken) Task {
            while await queue.Reader.WaitToReadAsync(token).ConfigureAwait(false) {
                if queue.Reader.TryRead(out let message) {
                    await HandleNotificationAsync(message, token).ConfigureAwait(false)
                }
            }
        }

        private async func HandleNotificationAsync(next Work, token CancellationToken) Task {
            using let message = next.Message
            token.ThrowIfCancellationRequested()
            let handle = SpawnHandler(next, token)
            try {
                await handle.Completion.ConfigureAwait(false)
            } catch (Exception) {
                RecordFailure(handle)
            }
        }

        private func SpawnHandler(next Work, token CancellationToken) OwnedTaskHandle {
            let run Func[CancellationToken, Task] = handlerToken -> {
                handlerToken.ThrowIfCancellationRequested()
                next.Before?.Invoke()
                return handler.Invoke(next.Message, handlerToken)
            }
            return tasks.Spawn(run, token)
        }

        private func RecordFailure(handle OwnedTaskHandle) {
            if let fault = handle.Fault { let _ = Interlocked.CompareExchange[Exception?](ref failure, fault, nil) }
        }

        internal func Finish() Task {
            let _ = queue.Writer.TryComplete()
            // Release the reader's reservation after the last bypass has been dispatched.
            FinishBypass()
            if let serial = work { return Task.WhenAll(serial.Completion, bypassesDrained.Task) }
            return bypassesDrained.Task
        }

        internal func Stop() {
            Discard()
            FramedJsonRpcConnection.DisposeAfterCancellation(stop, stop.CancelAsync())
        }

        internal func Discard() {
            let _ = queue.Writer.TryComplete()
            while queue.Reader.TryRead(out let next) { next.Message.Dispose() }
        }
    }

    private class HandlerCompletion {
        private let message InboundJsonRpcMessage
        private let work OwnedTaskHandle

        internal init(message InboundJsonRpcMessage, work OwnedTaskHandle) {
            this.message = message
            this.work = work
        }

        internal func ReleaseWhenComplete() {
            let completion = work.Completion
            if completion.IsCompleted {
                message.Dispose()
            } else {
                completion.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(message.Dispose)
            }
        }
    }

    private async func RunCoreAsync(dispatch Action[InboundJsonRpcMessage, CancellationToken], cancellationToken CancellationToken,
                              notifications NotificationWorker? = nil, onReady Action[OutboundFrameWriter]? = nil,
                              isDuplicate Func[JsonRpcIdToken, bool]? = nil, onFatalClose Action? = nil,
                              teardown ConnectionTeardown? = nil) Task {
        if Interlocked.Exchange(ref started, 1) != 0 { throw InvalidOperationException("The connection has already run.") }
        fatalTeardown = teardown
        trackNonRequests = notifications == nil
        using let readerStop = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, tasks.Token)
        let requests = CancellationTokenSource()
        let writerStop = CancellationTokenSource()
        var clean = false
        var output OutboundFrameWriter? = nil
        try {
            let ready = OutboundFrameWriter(tasks, codec, sink, _ -> {
                teardown?.WriterFailed?.Invoke()
                OnWriterFault()
            }, writerStop.Token, teardown?.EnterWriterContext, teardown?.ReportBestEffortFailure, timeProvider)
            output = ready
            Volatile.Write[OutboundFrameWriter?](ref writer, output)
            onReady?.Invoke(ready)
            clean = await ReadLoopAsync(ready, dispatch, readerStop.Token, requests.Token, isDuplicate, onFatalClose).
                ConfigureAwait(false)
        } finally {
            await TeardownAsync(clean, output, requests, writerStop, notifications, teardown ?? ConnectionTeardown(),
                readerStop.Token).ConfigureAwait(false)
        }
    }

    private func OnWriterFault() {
        Interlocked.Exchange(ref writerFailed, 1)
        let _ = repliesDrained.TrySetResult()
        input.CancelPendingRead()
    }

    private async func ReadLoopAsync(output OutboundFrameWriter, dispatch Action[InboundJsonRpcMessage, CancellationToken],
                                     cancellationToken CancellationToken, requestToken CancellationToken,
                                     isDuplicate Func[JsonRpcIdToken, bool]?, onFatalClose Action?) Task[bool] {
        for {
            let action = DispatchRead(await codec.ReadNextAsync(cancellationToken).ConfigureAwait(false),
                output, dispatch, requestToken)
            switch action {
                case _ is ContinueReading {}
                case rejected is Reject {
                    if let limit = rejected.Rejection.Limit {
                        await FinishLimitAsync(output, limit, cancellationToken, onFatalClose).ConfigureAwait(false)
                        return false
                    }
                    FinishRejected(output, rejected.Rejection, isDuplicate)
                }
                case _ is UnsupportedEncoding {
                    QueueFailure(output, JsonRpcClassifier.ParseErrorCode, "MessagePack bodies are not supported.")
                }
                case error is Fault {
                    await FinishFatalAsync(output, ErrorResponse(JsonRpcClassifier.ParseErrorCode, error.Message),
                        Limits.ParseErrorAndPostShutdownFlushTimeout, cancellationToken, onFatalClose).ConfigureAwait(false)
                    return false
                }
                case _ is Eof { return Volatile.Read(in writerFailed) == 0 && !cancellationToken.IsCancellationRequested }
                case _ is Stop { return false }
            }
        }
    }

    // Keep the staging body out of asynchronous error writes, including refusals.
    private func DispatchRead(result FrameReadResult, output OutboundFrameWriter,
                              dispatch Action[InboundJsonRpcMessage, CancellationToken],
                              cancellationToken CancellationToken) ReadAction {
        switch result {
            case frame is Frame {
                admission.SkipFrame()
                if let rejection = DispatchFrame(frame, output, dispatch, cancellationToken) { return Reject(rejection) }
                return ContinueReading{}
            }
            case _ is DrainedFrame {
                return admission.Unsupported ? UnsupportedEncoding{} : Reject(admission.TakeRejection())
            }
            case error is FatalError { return Fault(error.Message) }
            case _ is EndOfStream { return Eof{} }
            case _ is Faulted { return Stop{} }
        }
    }

    private async func TeardownAsync(clean bool, output OutboundFrameWriter?, requests CancellationTokenSource,
        writerStop CancellationTokenSource, notifications NotificationWorker?, steps ConnectionTeardown,
        readerToken CancellationToken) Task {
        try {
            await DrainConnectionAsync(clean, output, requests, notifications, steps, readerToken).ConfigureAwait(false)
        } finally {
            var joined = false
            try {
                joined = await StopWriterAsync(output, writerStop, steps).ConfigureAwait(false)
            } finally {
                FinishTeardown(output, requests, steps, joined)
            }
        }
    }

    private func FinishTeardown(output OutboundFrameWriter?, requests CancellationTokenSource, steps ConnectionTeardown, joined bool) {
        try {
            DisposeAfterCancellation(requests, requestCancellation ?? requests.CancelAsync())
            FinishTransport(steps)
        } finally {
            if joined || output == nil { ReportWriterShutdown(steps, false) }
            else { output.OnEnded(() -> ReportWriterShutdown(steps, true)) }
        }
    }

    private async func DrainConnectionAsync(clean bool, output OutboundFrameWriter?, requests CancellationTokenSource,
        notifications NotificationWorker?, steps ConnectionTeardown, readerToken CancellationToken) Task {
        let halfClosed = clean && steps.StdioHalfClose && output?.IsAccepting == true
        if halfClosed {
            // Stdin EOF leaves stdout available. Give already dispatched requests a bounded
            // chance to reply before the connection is marked closed and requests are cancelled.
            HandlerFinished()
            try { await drained.Task.WaitAsync(Limits.RequestCloseGrace, timeProvider).ConfigureAwait(false) }
            catch (TimeoutException) {}
        }
        steps.Begin?.Invoke(clean)
        if clean { steps.Emit("peer_eof") }
        await DrainNotificationsAsync(notifications, steps).ConfigureAwait(false)
        requestCancellation = requests.CancelAsync()
        if !halfClosed { HandlerFinished() }
        if clean { await GiveRequestGraceAsync(steps).ConfigureAwait(false) }
        await (fatalCleanup ?? CleanupAsync(steps)).ConfigureAwait(false)
        steps.RejectCallbacks?.Invoke()
        if clean { await DrainCleanConnectionAsync(output, steps, readerToken).ConfigureAwait(false) }
    }

    private async func DrainCleanConnectionAsync(output OutboundFrameWriter?, steps ConnectionTeardown,
        readerToken CancellationToken) Task {
        await DrainRequestsAsync(steps).ConfigureAwait(false)
        await FlushAsync(output, steps, readerToken).ConfigureAwait(false)
    }

    private async func DrainNotificationsAsync(notifications NotificationWorker?, steps ConnectionTeardown) Task {
        steps.Emit("notification_worker")
        try {
            var completion Task
            if let worker = notifications {
                completion = worker.Finish()
            } else {
                ActionDispatchFinished()
                completion = actionDispatchesDrained.Task
            }
            await completion.WaitAsync(Limits.NotificationDrainTimeout, timeProvider).ConfigureAwait(false)
            if let failure = notifications?.Failure { steps.Emit("notification_worker_failed", true, failure) }
            else { steps.Emit("notification_worker_complete") }
        } catch (TimeoutException) {
            steps.Emit("notification_worker_timed_out", true)
        } catch (failure Exception) {
            steps.Emit("notification_worker_failed", true, failure)
        } finally {
            notifications?.Stop()
        }
    }

    private async func GiveRequestGraceAsync(steps ConnectionTeardown) Task {
        steps.Emit("active_request_grace")
        try { await drained.Task.WaitAsync(Limits.RequestCloseGrace, timeProvider).ConfigureAwait(false) }
        catch (TimeoutException) {}
    }

    private async func DrainRequestsAsync(steps ConnectionTeardown) Task {
        steps.Emit("active_requests")
        try {
            await drained.Task.WaitAsync(Limits.RequestDrainTimeout, timeProvider).ConfigureAwait(false)
            steps.Emit("active_requests_complete")
        } catch (TimeoutException) {
            steps.Emit("active_requests_timed_out", true)
        }
    }

    private async func StopWriterAsync(output OutboundFrameWriter?, writerStop CancellationTokenSource,
        steps ConnectionTeardown) Task[bool] {
        Volatile.Write[OutboundFrameWriter?](ref writer, nil)
        if steps.Tracked {
            if output == nil { writerStop.Dispose() }
            else {
                let _ = output.Complete()
                output.OnCompleted(writerStop.Dispose)
            }
        } else {
            output?.Stop()
            DisposeAfterCancellation(writerStop, writerStop.CancelAsync())
        }
        let start = timeProvider.GetTimestamp()
        steps.QueueWriterPhase("writer_join")
        if output == nil || (await WaitForWriterAsync(output, start, Limits.WriterJoinAfterSealTimeout).ConfigureAwait(false)) != nil {
            steps.QueueWriterPhase("writer_join_complete")
            return true
        }
        steps.QueueWriterPhase("writer_join_timed_out", true, traceFallback: true)
        return false
    }

    private async func WaitForWriterAsync(output OutboundFrameWriter, start int64, budget TimeSpan,
                                         token CancellationToken = default(CancellationToken)) Task[OutboundWriterEnd?] {
        let remaining = budget - timeProvider.GetElapsedTime(start)
        if remaining > TimeSpan.Zero {
            let interval = TimeSpan.FromMilliseconds(Math.Ceiling(remaining.TotalMilliseconds))
            try { await output.WaitForEndAsync(interval, token).ConfigureAwait(false) }
            catch (TimeoutException) {}
            catch (OperationCanceledException) when (token.IsCancellationRequested) {}
        }
        return output.EndWithin(start, budget)
    }

    private func ReportWriterShutdown(steps ConnectionTeardown, late bool) {
        // The writer has ended, so an owed final error frame can no longer reach the peer.
        if Volatile.Read(in fatalFrame) == 1 { steps.FinalFrameLost?.Invoke() }
        steps.Quiesced?.Invoke()
        steps.QueueWriterPhase("writer_shutdown_complete", traceFallback: late)
        steps.QueueWriterPhase("complete")
    }

    private func FinishTransport(steps ConnectionTeardown) {
        admission.Dispose()
        try { closeTransport() }
        finally {
            try { input.Complete() }
            finally { steps.Complete?.Invoke() }
        }
    }

    private func CleanupAsync(steps ConnectionTeardown) Task {
        steps.Emit("handle_close")
        if let cleanup = steps.Cleanup {
            try {
                let owner = steps.CreateCleanupOwner?.Invoke() ?? OwnedTaskScope(timeProvider)
                let run Func[CancellationToken, Task] = _ -> cleanup.Invoke(CancellationToken.None)
                let handle = owner.Spawn(run)
                let release = ReleaseCleanupAsync(handle.Completion, owner)
                if let own = steps.OwnCleanup { own.Invoke(release) }
                else {
                    release.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> { let _ = release.Exception })
                }
                return ObserveCleanupAsync(handle, steps)
            } catch (failure Exception) {
                steps.Emit("handle_close_failed", true, failure)
            }
        } else { steps.Emit("handle_close_complete") }
        return Task.CompletedTask
    }

    private async func ObserveCleanupAsync(handle OwnedTaskHandle, steps ConnectionTeardown) Task {
        try {
            await handle.Completion.WaitAsync(Limits.ConnectionCloseCleanupTimeout, timeProvider).ConfigureAwait(false)
            steps.Emit("handle_close_complete")
        } catch (failure TimeoutException) {
            if Object.ReferenceEquals(failure, handle.Fault) {
                steps.Emit("handle_close_failed", true, failure)
            } else {
                steps.Emit("handle_close_timed_out", true)
                let late = handle.Completion
                late.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
                    steps.Emit(late.IsCompletedSuccessfully ? "handle_close_complete" : "handle_close_failed",
                        !late.IsCompletedSuccessfully, handle.Fault)
                })
            }
        } catch (failure Exception) {
            steps.Emit("handle_close_failed", true, failure)
        }
    }

    private async func ReleaseCleanupAsync(completion Task, owner OwnedTaskScope) Task {
        try { await completion.ConfigureAwait(false) }
        catch (Exception) {
            // Reported by the teardown observer.
        }
        await owner.RequestDisposal().ConfigureAwait(false)
    }

    private async func FlushAsync(output OutboundFrameWriter?, steps ConnectionTeardown, readerToken CancellationToken) Task {
        steps.Emit("flush")
        if output == nil {
            steps.Emit("flush_unavailable")
            return
        }
        let _ = output.Complete()
        let start = timeProvider.GetTimestamp()
        let end = await WaitForWriterAsync(output, start, Limits.ConnectionFlushTimeout, readerToken).ConfigureAwait(false)
        if end == nil {
            if readerToken.IsCancellationRequested { steps.Emit("flush_cancelled") }
            else { steps.Emit("flush_timed_out", true) }
            return
        }
        let failure = end.Failure
        if failure is OperationCanceledException { steps.Emit("flush_cancelled") }
        else if failure != nil { steps.Emit("flush_unavailable", true, failure) }
        else { steps.Emit("flush_complete") }
    }

    private func HandlerFinished() {
        if Interlocked.Decrement(ref activeHandlers) == 0 { let _ = drained.TrySetResult() }
    }

    private func ActionDispatchFinished() {
        if Interlocked.Decrement(ref activeActionDispatches) == 0 { actionDispatchesDrained.SetResult() }
    }

    private func ReleaseReplySlot() {
        if Interlocked.Decrement(ref activeReplies) == 0 { let _ = repliesDrained.TrySetResult() }
    }

    private func FinishLimitAsync(output OutboundFrameWriter, limit FatalLimit, cancellationToken CancellationToken,
        onFatalClose Action?) Task {
        let variant = limit.LimitName == "nesting" ? 0 : 1
        let text = InterfaceStrings.Format(StringKeys.S02_021, variant)
        return FinishFatalAsync(output, ErrorResponse(limit.Failure.Code, text, limit),
            Limits.FatalLimitFlushTimeout, cancellationToken, onFatalClose)
    }

    private async func FinishFatalAsync(output OutboundFrameWriter, body ReadOnlyMemory[uint8],
                                  timeout TimeSpan, cancellationToken CancellationToken, onFatalClose Action?) Task {
        // Fence new callbacks before arming the timer, but count the close claim against the budget.
        let start = timeProvider.GetTimestamp()
        let steps = fatalTeardown
        steps?.ClaimFatalClose?.Invoke()
        using let expired = CancellationTokenSource()
        using let deadline = BudgetDeadline(timeProvider, start, timeout, () -> CancelFatalDeadline(expired))
        deadline.Arm()
        if timeProvider.GetElapsedTime(start) >= timeout { expired.Cancel() }
        Volatile.Write(ref fatalFrame, 1)
        onFatalClose?.Invoke()
        steps?.RejectCallbacks?.Invoke()
        using let wait = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, expired.Token)
        // Start cleanup without delaying a final reply that does not depend on it.
        if steps != nil { fatalCleanup = CleanupAsync(steps) }
        ReleaseReplySlot()
        try {
            await DrainFatalAsync(output, body, start, timeout, expired, wait.Token).ConfigureAwait(false)
        } catch (OperationCanceledException) {
            if !expired.IsCancellationRequested || cancellationToken.IsCancellationRequested { rethrow }
            // Cancelled requests must not enqueue new frames after the fatal budget expires.
            if steps?.Tracked == true { let _ = output.Complete() }
            else { output.Stop() }
        }
    }

    private async func DrainFatalAsync(output OutboundFrameWriter, body ReadOnlyMemory[uint8],
        start int64, timeout TimeSpan, expired CancellationTokenSource, cancellationToken CancellationToken) Task {
        await repliesDrained.Task.WaitAsync(cancellationToken).ConfigureAwait(false)
        cancellationToken.ThrowIfCancellationRequested()
        Volatile.Write[OutboundFrameWriter?](ref writer, nil)
        let _ = output.CompleteWithFinalFrame(body, MarkFatalFrameFlushed, () ->
            !cancellationToken.IsCancellationRequested && timeProvider.GetElapsedTime(start) < timeout)
        if timeProvider.GetElapsedTime(start) >= timeout { expired.Cancel() }
        cancellationToken.ThrowIfCancellationRequested()
        await output.WaitForCompletionAsync(cancellationToken).ConfigureAwait(false)
    }

    private func MarkFatalFrameFlushed() { Volatile.Write(ref fatalFrame, 2) }

    private func CancelFatalDeadline(expired CancellationTokenSource) {
        try { expired.Cancel() }
        catch (ObjectDisposedException) {} // A timer delivery can race successful completion.
    }

    private func DispatchFrame(frame Frame, output OutboundFrameWriter,
                               dispatch Action[InboundJsonRpcMessage, CancellationToken],
                               cancellationToken CancellationToken) DecodedRejection? {
        let inspection = JsonRpcClassifier.Inspect(frame.Body)
        let kind = inspection.Kind
        switch kind {
            case EnvelopeKind.DepthLimit {
                return DecodedRejection(kind, default(JsonRpcIdToken), JsonRpcClassifier.DepthLimit as FatalLimit)
            }
            case EnvelopeKind.IdLimit {
                return DecodedRejection(kind, default(JsonRpcIdToken), JsonRpcClassifier.IdLimit as FatalLimit)
            }
            case EnvelopeKind.Malformed or EnvelopeKind.Invalid {
                return DecodedRejection(kind, default(JsonRpcIdToken), nil)
            }
            case EnvelopeKind.Unknown { return nil }
            default { }
        }
        var lease = kind == EnvelopeKind.Request ? admission.TryReserve(frame.WireLength) : nil
        if kind == EnvelopeKind.Request && lease == nil {
            let id = ReadOnlyMemory[uint8](frame.Body.Slice(inspection.IdStart, inspection.IdLength).ToArray())
            return DecodedRejection(kind, JsonRpcIdToken(inspection.IdType, id), nil)
        }
        try {
            let classification = JsonRpcClassifier.Classify(frame.Body, inspection, tryAcceptResponse, ownsInput: true)
            let message JsonRpcMessage? = switch classification {
                case request is Request: request.Message
                case notification is Notification: notification.Message
                case response is Response: response.Message
                case response is ErrorResponse: response.Message
                default: nil
            }
            if let accepted = message {
                let isRequest = classification is Request
                var finished Action? = nil
                if isRequest {
                    let _ = Interlocked.Increment(ref activeReplies)
                    let _ = Interlocked.Increment(ref activeHandlers)
                    finished = HandlerFinished
                } else if trackNonRequests {
                    let _ = Interlocked.Increment(ref activeActionDispatches)
                    finished = ActionDispatchFinished
                }
                let releaseReply Action? = isRequest ? ReleaseReplySlot : nil
                let owned = InboundJsonRpcMessage(classification, accepted, lease, finished,
                    isRequest ? output : nil, releaseReply)
                lease = nil
                try { dispatch.Invoke(owned, cancellationToken) }
                catch (Exception) {
                    owned.Dispose()
                    rethrow
                }
            } else {
                switch classification {
                    case _ is ParseError {
                        return DecodedRejection(EnvelopeKind.Malformed, default(JsonRpcIdToken), nil)
                    }
                    default { }
                }
            }
            return nil
        } finally {
            lease?.Dispose()
        }
    }

    private func FinishRejected(output OutboundFrameWriter, rejected DecodedRejection, isDuplicate Func[JsonRpcIdToken, bool]?) {
        switch rejected.Kind {
            case EnvelopeKind.Request {
                let envelope = isDuplicate?.Invoke(rejected.Id) == true ? duplicateEnvelope : refusalEnvelope
                let _ = output.TryEnqueue(BufferedRefusal(rejected.Id.RawUtf8, envelope))
            }
            case EnvelopeKind.Malformed {
                QueueFailure(output, JsonRpcClassifier.ParseErrorCode)
            }
            case EnvelopeKind.Invalid {
                QueueFailure(output, JsonRpcClassifier.InvalidRequestCode)
            }
            default { }
        }
    }

    private func BufferedRefusal(validatedId ReadOnlyMemory[uint8], envelope RefusalEnvelope) ReadOnlyMemory[uint8] {
        // The scanner or classifier validated this token in the full envelope.
        let start = envelope.Prefix.Length
        let end = start + validatedId.Length
        let bytes = [end + envelope.Suffix.Length]uint8
        envelope.Prefix.Span.CopyTo(bytes.AsSpan())
        validatedId.Span.CopyTo(bytes.AsSpan(start))
        envelope.Suffix.Span.CopyTo(bytes.AsSpan(end))
        return ReadOnlyMemory[uint8](bytes)
    }

    private class ConnectionAdmission : IFrameScanAdmission, IDisposable {
        private let requests RetainedBytesBudget
        private let mayAcceptResponse Func[JsonRpcIdToken, bool]?
        private var scanner RejectedRpcEnvelope?
        private var discarding bool
        private var probeDone bool
        internal prop Unsupported bool
        internal init(requests RetainedBytesBudget, mayAcceptResponse Func[JsonRpcIdToken, bool]?) {
            this.requests = requests
            this.mayAcceptResponse = mayAcceptResponse
        }

        internal func TryReserve(wireLength int64) IDisposable? -> requests.TryReserve(wireLength)

        public func TryBuffer(encoding FrameEncoding, wireLength int64) bool -> StartBody(encoding, wireLength)

        public func StartBody(encoding FrameEncoding, bodyLength int64) bool {
            Unsupported = encoding != FrameEncoding.Json
            return !Unsupported
        }

        public func OnDrainedChunk(chunk ReadOnlySequence[uint8], isFinal bool) {}

        public func KeepChunk(chunk ReadOnlySequence[uint8], wireLength int64, isFinal bool) bool {
            if Unsupported { return false }
            let scan = scanner ?? RejectedRpcEnvelope()
            scanner = scan
            scan.Feed(chunk, isFinal)
            if discarding { return false }
            if scan.HasFailure || (scan.HasRequestShape &&
                wireLength > requests.Capacity - requests.RetainedBytes - Limits.RetainedRequestOverheadBytes) {
                discarding = true
                return false
            }
            if scan.HasReplyShape && !probeDone {
                probeDone = true
                if let probe = mayAcceptResponse {
                    discarding = !probe(scan.IdToken)
                }
            }
            return !discarding
        }

        public func SkipFrame() {
            scanner?.Reset()
            discarding = false
            probeDone = false
        }

        internal func TakeRejection() DecodedRejection {
            let scan = scanner!!
            let outcome = DecodedRejection(scan.Kind, scan.IdToken, scan.Limit as FatalLimit)
            SkipFrame()
            return outcome
        }

        public func Dispose() {
            scanner = nil
        }
    }

    private func QueueFailure(output OutboundFrameWriter, code int32, message string? = nil) {
        let text = message ?? (switch code {
            case JsonRpcClassifier.InvalidRequestCode: "Invalid Request"
            default: "Parse error"
        })
        let _ = output.TryEnqueue(ErrorResponse(code, text))
    }

    private func ErrorResponse(code int32, message string, limit FatalLimit? = nil) ReadOnlyMemory[uint8] {
        let buffer = ArrayBufferWriter[uint8]()
        using let json = Utf8JsonWriter(buffer)
        WriteErrorStart(json)
        json.WriteNullValue()
        json.WriteStartObject("error")
        json.WriteNumber("code", code)
        json.WriteString("message", message)
        if let detail = limit {
            json.WriteStartObject("data")
            json.WriteString("limit", detail.LimitName)
            json.WriteNumber("max", detail.Maximum)
            json.WriteEndObject()
        }
        json.WriteEndObject()
        json.WriteEndObject()
        json.Flush()
        return buffer.WrittenMemory
    }

}
