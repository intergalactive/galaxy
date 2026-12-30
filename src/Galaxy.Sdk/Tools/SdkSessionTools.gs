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
    // The tool set sent by an in-flight setTools; requests for its new names wait for the reply.
    private var pendingSet Dictionary[string, AIFunction]? = nil
    private var pendingOutcome TaskCompletionSource[bool]? = nil

    internal const FinishedRequestLimit int32 = 4096
    internal const SetNotAppliedText string = "The tool is not available because the session tool set was not applied."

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
        lock gate {
            pendingSet = next
            pendingOutcome = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        }
    }

    // Applies the pending set only when the runtime accepted it, then releases the requests parked on it.
    internal func CompleteSet(applied bool) {
        var outcome TaskCompletionSource[bool]? = nil
        lock gate {
            if applied {
                if let next = pendingSet { handlers = next }
            }
            outcome = pendingOutcome
            pendingSet = nil
            pendingOutcome = nil
        }
        let _ = outcome?.TrySetResult(applied)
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
            var function AIFunction? = nil
            var awaiting Task[bool]? = nil
            if handlers.TryGetValue(name, out let current) && current != nil {
                function = current
            } else if let next = pendingSet {
                // The runtime may already use the set it is still answering; park the call until the reply.
                if next.TryGetValue(name, out let added) && added != nil {
                    function = added
                    awaiting = pendingOutcome?.Task
                }
            }
            guard let handler = function else { return nil }
            let call = ToolCall(requestId, name, handler, data, requested.Envelope.AgentId, CancellationTokenSource.CreateLinkedTokenSource(stop))
            call.Awaiting = awaiting
            calls.Add(requestId, call)
            return _ -> RunAsync(call)
        }
    }

    internal func MarkCompleted(event SessionEvent) {
        guard let completed = event as ExternalToolCompletedEvent else { return }
        lock gate {
            if calls.TryGetValue(completed.Data.RequestId, out let call) { call.Cancelled = true }
        }
    }

    internal func CancelCompleted(event SessionEvent) Task {
        guard let completed = event as ExternalToolCompletedEvent else { return Task.FromResult(true) }
        var call ToolCall? = nil
        lock gate { let _ = calls.TryGetValue(completed.Data.RequestId, out call) }
        if let running = call {
            try { running.Source.Cancel() }
            catch (ObjectDisposedException) { }
        }
        return Task.FromResult(true)
    }

    private async func RunAsync(call ToolCall) Task {
        // Handlers must not inherit the trace of whoever started the client or the reader.
        Activity.Current = nil
        try {
            if let awaiting = call.Awaiting {
                if !(await awaiting.ConfigureAwait(false)) {
                    if !TryClaim(call) { return }
                    if let delivery = await TryAnswerAsync(call, nil, SetNotAppliedText).ConfigureAwait(false) {
                        let _ = await TryAnswerAsync(call, nil, ErrorText(delivery)).ConfigureAwait(false)
                    }
                    return
                }
            }
            var result JsonElement? = nil
            var error string? = nil
            try {
                let value = await InvokeAsync(call).ConfigureAwait(false)
                result = Normalize(call.Function, value)
            } catch (failure Exception) {
                if !call.Source.IsCancellationRequested { eventLog?.LogCallbackError("tool handler", "external_tool.requested", failure) }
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
            lock gate {
                if calls.TryGetValue(call.RequestId, out let current) && current == call {
                    let _ = calls.Remove(call.RequestId)
                    RememberFinished(call.RequestId)
                }
            }
            call.Source.Dispose()
        }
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
            if call.Cancelled || disconnected.Invoke() { return false }
            return true
        }
    }

    private async func InvokeAsync(call ToolCall) Task[object?] {
        let token = call.Source.Token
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
        guard let connection = rpc else { throw InvalidOperationException("The SDK session is disconnected.") }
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

    private sealed class ToolCall(RequestId string, ToolName string, Function AIFunction, Data ExternalToolRequestedData,
                                  AgentId string?, Source CancellationTokenSource) {
        internal var Cancelled bool = false
        internal var Awaiting Task[bool]? = nil
    }
}
