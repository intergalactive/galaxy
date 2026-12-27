package Galaxy.Sdk

import Galaxy.Base.Strings
import System
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal class SdkInboundCall {
    private let gate object = Object()
    private let source CancellationTokenSource = CancellationTokenSource()
    private let abandoned TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private var report Action[SdkInboundCall, SdkCallbackReply]?
    private var handlerFinished bool
    private var signalFinished bool
    private var worker Task?
    private var signal Task?
    private var application Task[JsonElement]?
    internal prop Key string { get; }
    internal prop Id JsonElement { get; }
    internal prop Method string { get; }
    internal let Context SdkSessionInitialization.CallbackContext?

    internal init(key string, id JsonElement, method string, report Action[SdkInboundCall, SdkCallbackReply],
                  context SdkSessionInitialization.CallbackContext?) {
        Key = key
        Id = id
        Method = method
        Context = context
        this.report = report
    }

    internal func Start(dispatch Func[string, JsonElement?, CancellationToken, Task[JsonElement]?]?, parameters JsonElement?,
                        tryClaimStart Func[SdkInboundCall, bool], schedule Action[Func[Task]]?, timing SdkDispatchTiming?) {
        let scopedDispatch = WithContext(dispatch)
        if let scheduler = schedule { scheduler.Invoke(() -> InvokeAsync(scopedDispatch, parameters, tryClaimStart, timing)) }
        else { worker = Task.Run(() -> InvokeAsync(scopedDispatch, parameters, tryClaimStart, timing)) }
    }

    private func WithContext(dispatch Func[string, JsonElement?, CancellationToken, Task[JsonElement]?]?)
                             Func[string, JsonElement?, CancellationToken, Task[JsonElement]?]? {
        guard let context = Context else { return dispatch }
        if dispatch == nil { return nil }
        return (method, parameters, token) -> {
            using let callbackScope = context.Enter()
            return dispatch.Invoke(method, parameters, token)
        }
    }

    internal func Abandon() {
        lock gate {
            report = nil
            let _ = abandoned.TrySetResult(true)
        }
    }

    internal func SignalCancellation() {
        // Token registrations are application code too; neither protocol loop waits for them.
        signal = Task.Run(() -> {
            try { source.Cancel() }
            catch (AggregateException) { }
            finally {
                lock gate {
                    signalFinished = true
                    if handlerFinished { source.Dispose() }
                }
            }
        })
    }

    private async func InvokeAsync(
        dispatch Func[string, JsonElement?, CancellationToken, Task[JsonElement]?]?, parameters JsonElement?,
        tryClaimStart Func[SdkInboundCall, bool], timing SdkDispatchTiming?
    ) Task {
        var observingLateHandler = false
        var startedAt int64? = nil
        try {
            if !tryClaimStart.Invoke(this) { return }
            if timing != nil { startedAt = SdkDispatchTiming.Start() }
            application = dispatch?.Invoke(Method, parameters, source.Token)
            if let handled = application {
                if !await HandlerWonAsync(handled, abandoned.Task).ConfigureAwait(false) {
                    observingLateHandler = true
                    handled.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
                        let _ = handled.Exception
                        HandlerFinished()
                    })
                    return
                }
                let result = await handled.ConfigureAwait(false)
                Publish(SdkCallbackReply(Id, result, nil))
            } else {
                Publish(SdkCallbackReply(Id, nil, SdkCallbackError(-32601,
                    InterfaceStrings.Format("S02-003", []StringSlot{StringSlot("method", Method)}))))
            }
        } catch (error SdkCallbackRoutingError) {
            Publish(SdkCallbackReply(Id, nil, SdkCallbackError(-32603, error.Message)))
        } catch (Exception) {
            // Self-cancellation is a handler failure; only the connection can abandon the call.
            Publish(SdkCallbackReply.Failure(Id, Method))
        } finally {
            if !observingLateHandler { HandlerFinished() }
            if let start = startedAt { timing?.Record(start, true) }
        }
    }

    private async func HandlerWonAsync(handler Task, abandon Task) Task[bool] ->
        Object.ReferenceEquals(await Task.WhenAny(handler, abandon).ConfigureAwait(false), handler)

    private func HandlerFinished() {
        lock gate {
            handlerFinished = true
            if !abandoned.Task.IsCompleted || signalFinished { source.Dispose() }
        }
    }

    private func Publish(reply SdkCallbackReply) {
        var receiver Action[SdkInboundCall, SdkCallbackReply]?
        lock gate {
            receiver = report
            report = nil
        }
        receiver?.Invoke(this, reply)
    }
}
