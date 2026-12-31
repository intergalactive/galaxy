package Galaxy.Sdk

import Galaxy.Base.Protocol
import Galaxy.Contracts
import Microsoft.Extensions.AI
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks

// Runs SDK-owned tool handlers for external_tool.requested and answers them (spec 16 §11.2).
internal sealed class SdkSessionTools {
    private let gate object = Object()
    private let sessionId string
    private let rpc SdkRpcRequests?
    private let callFeature Func[string, string, JsonElement?, int32, CancellationToken, Task[JsonElement]]?
    private let eventLog SdkSessionEventLog?
    private let stop CancellationToken
    private let disconnected Func[bool]
    private let calls Dictionary[string, ToolCall] = Dictionary[string, ToolCall](StringComparer.Ordinal)
    private var handlers Dictionary[string, AIFunction] = Dictionary[string, AIFunction](StringComparer.Ordinal)
    // Finished request ids, oldest first, so a redelivered request never runs a handler twice.
    private let finished HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let finishedOrder Queue[string] = Queue[string]()
    private var pendingSet Dictionary[string, AIFunction]? = nil
    private let held LinkedList[ToolCall] = LinkedList[ToolCall]()

    internal const FinishedRequestLimit int32 = 4096

    internal init(sessionId string, rpc SdkRpcRequests?,
                  callFeature Func[string, string, JsonElement?, int32, CancellationToken, Task[JsonElement]]?,
                  eventLog SdkSessionEventLog?, stop CancellationToken, disconnected Func[bool]) {
        this.sessionId = sessionId
        this.rpc = rpc
        this.callFeature = callFeature
        this.eventLog = eventLog
        this.stop = stop
        this.disconnected = disconnected
    }

    internal func Replace(next Dictionary[string, AIFunction]) Dictionary[string, AIFunction] {
        lock gate {
            let previous = handlers
            handlers = next
            return previous
        }
    }

    internal func BeginSet(next Dictionary[string, AIFunction]) {
        lock gate { pendingSet = next }
    }

    internal func CompleteSet(applied bool) {
        let ready = List[ToolCall]()
        lock gate {
            if applied {
                if let next = pendingSet { handlers = next }
            }
            pendingSet = nil
            while held.First is LinkedListNode[ToolCall] node {
                let call = node.Value
                held.RemoveFirst()
                call.Held = nil
                let unavailable = InvocationUnavailable()
                if !unavailable && handlers.TryGetValue(call.ToolName, out let handler) {
                    call.Function = handler
                    call.Source = CancellationTokenSource.CreateLinkedTokenSource(stop)
                    ready.Add(call)
                } else {
                    FinishLocked(call, remember: unavailable)
                }
            }
        }
        // Queue in arrival order, but let each handler run independently of the others.
        for call in ready {
            SdkClientConnection.Observe(Task.Run(() -> RunAsync(call)))
        }
    }

    internal func DiscardHeld() {
        lock gate {
            while held.First is LinkedListNode[ToolCall] node {
                held.RemoveFirst()
                node.Value.Held = nil
                FinishLocked(node.Value, remember: true)
            }
        }
    }

    // Runs under the session gate at enqueue, so deduplication and cancellation follow event order.
    internal func Claim(event SessionEvent) Func[CancellationToken, Task]? {
        guard let requested = event as ExternalToolRequestedEvent else { return nil }
        let data = requested.Data
        if data.HasHandler == false { return nil }
        let name = data.ToolName ?? ""
        let requestId = data.RequestId
        if string.IsNullOrEmpty(requestId) { return nil }
        lock gate {
            if calls.ContainsKey(requestId) || finished.Contains(requestId) { return nil }
            let current AIFunction? = if handlers.TryGetValue(name, out let active) { active } else { nil }
            if pendingSet is Dictionary[string, AIFunction] next &&
               next.TryGetValue(name, out let replacement) && !Object.ReferenceEquals(current, replacement) {
                let call = NewCall(requested, name, requestId, replacement)
                call.Held = held.AddLast(call)
                return nil
            }
            guard let handler = current else { return nil }
            let call = NewCall(requested, name, requestId, handler)
            call.Source = CancellationTokenSource.CreateLinkedTokenSource(stop)
            return _ -> RunAsync(call)
        }
    }

    private func NewCall(event ExternalToolRequestedEvent, name string, requestId string, handler AIFunction) ToolCall {
        let call = ToolCall(requestId, name, handler, event.Data, event.Envelope.AgentId)
        calls.Add(requestId, call)
        return call
    }

    internal func MarkCompleted(event SessionEvent) {
        guard let completed = event as ExternalToolCompletedEvent else { return }
        lock gate {
            if calls.TryGetValue(completed.Data.RequestId, out let call) {
                call.Cancelled = true
                if let node = call.Held {
                    held.Remove(node)
                    call.Held = nil
                    FinishLocked(call, remember: true)
                }
            }
        }
    }

    internal func CancelCompleted(event SessionEvent) Task {
        guard let completed = event as ExternalToolCompletedEvent else { return Task.FromResult(true) }
        var call ToolCall? = nil
        lock gate { let _ = calls.TryGetValue(completed.Data.RequestId, out call) }
        if let running = call {
            try { running.Source?.Cancel() }
            catch (ObjectDisposedException) { }
        }
        return Task.FromResult(true)
    }

    private async func RunAsync(call ToolCall) Task {
        // Handlers must not inherit the trace of whoever started the client or the reader.
        Activity.Current = nil
        let source = call.Source!!
        try {
            if !TryClaim(call) { return }
            var result JsonElement? = nil
            var error string? = nil
            try {
                let value = await InvokeAsync(call).ConfigureAwait(false)
                result = Normalize(call.Function, value)
            } catch (failure Exception) {
                if !source.IsCancellationRequested { eventLog?.LogCallbackError("tool handler", "external_tool.requested", failure) }
                error = ErrorText(failure)
            }
            if !TryClaim(call) { return }
            if let answer = result {
                guard let delivery = await TryAnswerAsync(call, answer, nil).ConfigureAwait(false) else { return }
                // A claimed result that cannot be delivered is reported as an error, once.
                let _ = await TryAnswerAsync(call, nil, ErrorText(delivery)).ConfigureAwait(false)
                return
            }
            if let delivery = await TryAnswerAsync(call, nil, error!!).ConfigureAwait(false) {
                let _ = await TryAnswerAsync(call, nil, ErrorText(delivery)).ConfigureAwait(false)
            }
        } finally {
            lock gate { FinishLocked(call, remember: true) }
            source.Dispose()
        }
    }

    private func FinishLocked(call ToolCall, remember bool) {
        if remember { RememberFinished(call.RequestId) }
        let _ = calls.Remove(call.RequestId)
    }

    private async func TryAnswerAsync(call ToolCall, result JsonElement?, error string?) Task[Exception?] {
        try {
            let _ = await AnswerAsync(call, result, error).ConfigureAwait(false)
            return nil
        } catch (delivery Exception) {
            eventLog?.LogCallbackError("tool answer delivery", "external_tool.requested", delivery)
            return delivery
        }
    }

    private func RememberFinished(requestId string) {
        if !finished.Add(requestId) { return }
        finishedOrder.Enqueue(requestId)
        if finishedOrder.Count > FinishedRequestLimit { let _ = finished.Remove(finishedOrder.Dequeue()) }
    }

    private func TryClaim(call ToolCall) bool {
        lock gate {
            // Cancelled is set at enqueue of external_tool.completed, before the token is cancelled.
            if call.Cancelled || InvocationUnavailable() { return false }
            return true
        }
    }

    private func InvocationUnavailable() bool ->
        stop.IsCancellationRequested || disconnected.Invoke() || rpc?.Termination.IsCompleted == true

    private async func InvokeAsync(call ToolCall) Task[object?] {
        let token = call.Source!!.Token
        let data = call.Data
        var available IReadOnlyList[JsonElement]? = nil
        if call.ToolName == "tool_search_tool" && SdkToolDeclarations.HasFlag(call.Function, GalaxyTool.OverrideKey) {
            available = await ReadAvailableToolsAsync(token).ConfigureAwait(false)
        }
        let invocation = ToolInvocation(data.SessionId ?? sessionId, call.RequestId, data.ToolCallId, call.ToolName,
            data.Arguments, available, data.Traceparent, data.Tracestate, call.AgentId, token)
        let arguments = Arguments(call, data.Arguments)
        let context = Dictionary[object, object?]()
        context[typeof(ToolInvocation)] = invocation
        arguments.Context = context
        return await call.Function.InvokeAsync(arguments, token).ConfigureAwait(false)
    }

    private func Arguments(call ToolCall, value JsonElement) AIFunctionArguments {
        let arguments = AIFunctionArguments()
        if call.ToolName == "apply_patch" && SdkToolDeclarations.HasFlag(call.Function, GalaxyTool.OverrideKey) &&
           IsStringSchema(call.Function.JsonSchema) {
            var raw = ""
            if value.ValueKind == JsonValueKind.String {
                raw = value.GetString() ?? ""
            } else if value.ValueKind == JsonValueKind.Object && value.TryGetProperty("input", out let input) &&
                      input.ValueKind == JsonValueKind.String {
                raw = input.GetString() ?? ""
            }
            arguments["input"] = raw
            return arguments
        }
        if value.ValueKind == JsonValueKind.Object {
            for property in value.EnumerateObject() { arguments[property.Name] = property.Value.Clone() }
        }
        return arguments
    }

    private func IsStringSchema(schema JsonElement) bool ->
        schema.ValueKind == JsonValueKind.Object && schema.TryGetProperty("type", out let type) &&
        type.ValueKind == JsonValueKind.String && type.GetString() == "string"

    private async func ReadAvailableToolsAsync(token CancellationToken) Task[IReadOnlyList[JsonElement]?] {
        guard let call = callFeature else { return nil }
        try {
            let parameters = JsonSerializer.SerializeToElement(SessionToolsGetCurrentMetadataParams{SessionId: sessionId},
                RpcJsonContext.Default.SessionToolsGetCurrentMetadataParams)
            let reply = await call.Invoke("session.tools", "session.tools.getCurrentMetadata", parameters,
                SdkTimeouts.SendAndWaitMilliseconds, token).ConfigureAwait(false)
            let result = reply.Deserialize(RpcJsonContext.Default.SessionToolsGetCurrentMetadataResult)
            return result?.Tools
        } catch (failure Exception) {
            eventLog?.LogCallbackError("tool catalog", "external_tool.requested", failure)
            return nil
        }
    }

    private func AnswerAsync(call ToolCall, result JsonElement?, error string?) Task[JsonElement] {
        guard let connection = rpc else { throw SessionDisconnectedException() }
        let parameters = SessionToolsHandlePendingToolCallParams{
            SessionId: sessionId, RequestId: call.RequestId, Result: result ?? default(JsonElement), Error: error
        }
        let payload = JsonSerializer.SerializeToElement(parameters, RpcJsonContext.Default.SessionToolsHandlePendingToolCallParams)
        return connection.CallAsync("session.tools.handlePendingToolCall", payload, stop)
    }

    shared {
        // .NET exceptions have no portable error name, so an empty message reads as Error.
        internal func ErrorText(error Exception) string -> if string.IsNullOrEmpty(error.Message) { "Error" } else { error.Message }

        internal func Normalize(function AIFunction, value object?) JsonElement {
            if value == nil { return Text("") }
            if let text = value as string { return Text(text) }
            if let element = value as JsonElement? {
                if element.ValueKind == JsonValueKind.Null || element.ValueKind == JsonValueKind.Undefined { return Text("") }
                if element.ValueKind == JsonValueKind.String || IsResultObject(element) { return element.Clone() }
                return Wrap(element.GetRawText())
            }
            if let result = value as ToolResultObject { return Write(writer -> ToolResultObject.Write(writer, result)) }
            if let content = value as AIContent { return Contents(List[AIContent]{content}) }
            if let contents = value as IEnumerable[AIContent] { return Contents(contents) }
            let options = function.JsonSerializerOptions ?? AIJsonUtilities.DefaultOptions
            return Wrap(JsonSerializer.Serialize(value, options.GetTypeInfo(value.GetType())))
        }

        private func IsResultObject(element JsonElement) bool {
            if element.ValueKind != JsonValueKind.Object { return false }
            if !element.TryGetProperty("textResultForLlm", out let text) || text.ValueKind != JsonValueKind.String { return false }
            return element.TryGetProperty("resultType", out let type) && type.ValueKind == JsonValueKind.String &&
                ToolResultObject.IsResultType(type.GetString())
        }

        private func Contents(contents IEnumerable[AIContent]) JsonElement {
            let text = List[string]()
            let binaries = List[ToolBinaryResult]()
            for content in contents {
                if content == nil { continue }
                if let plain = content as TextContent {
                    text.Add(plain.Text ?? "")
                } else if let data = content as DataContent {
                    binaries.Add(ToolBinaryResult{
                        Data: data.Base64Data.ToString(), MimeType: data.MediaType,
                        Type: data.HasTopLevelMediaType("image") ? "image" : "resource", Description: data.Name
                    })
                } else {
                    let json string = JsonSerializer.Serialize(content as object, AIJsonUtilities.DefaultOptions.GetTypeInfo(typeof(AIContent)))
                    text.Add(json)
                }
            }
            return Write(writer -> ToolResultObject.Write(writer, ToolResultObject{
                TextResultForLlm: string.Join("\n", text),
                BinaryResultsForLlm: if binaries.Count == 0 { nil } else { binaries }
            }))
        }

        private func Wrap(json string) JsonElement ->
            Write(writer -> ToolResultObject.Write(writer, ToolResultObject{TextResultForLlm: json}))

        private func Text(value string) JsonElement -> Write(writer -> writer.WriteStringValue(value))

        private func Write(body Action[Utf8JsonWriter]) JsonElement {
            using let buffer = MemoryStream()
            {
                using let writer = Utf8JsonWriter(buffer)
                body.Invoke(writer)
            }
            using let document = JsonDocument.Parse(ReadOnlyMemory[byte](buffer.GetBuffer(), 0, int32(buffer.Length)),
                JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
            return document.RootElement.Clone()
        }
    }

    private sealed class ToolCall(RequestId string, ToolName string, function AIFunction, Data ExternalToolRequestedData,
                                  AgentId string?) {
        internal var Cancelled bool = false
        internal var Held LinkedListNode[ToolCall]? = nil
        internal var Function AIFunction = function
        internal var Source CancellationTokenSource? = nil
    }
}
