package Galaxy.Sdk

import Galaxy.Contracts
import Microsoft.Extensions.AI
import System
import System.Collections.Generic
import System.Text.Json
import System.Text.Json.Serialization.Metadata
import System.Threading
import System.Threading.Tasks

// Bounds every step of one sendAndWait by a single deadline. The deadline ends the wait only: it cancels the
// pending RPC wait and never sends session.abort. It owns the call's timer, linked token and session waits.
internal class SdkSendAndWaitDeadline : IDisposable {
    private let expired TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let cancelled TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let waits List[SdkSessionWait] = List[SdkSessionWait]()
    private let stop CancellationTokenSource
    private let timer ITimer
    private let registration CancellationTokenRegistration
    private let caller CancellationToken
    private let milliseconds int32

    internal init(clock TimeProvider, token CancellationToken, milliseconds int32) {
        caller = token
        this.milliseconds = milliseconds
        stop = CancellationTokenSource.CreateLinkedTokenSource(token)
        timer = clock.CreateTimer(_ -> { let _ = expired.TrySetResult(true) }, nil,
            TimeSpan.FromMilliseconds(milliseconds), Timeout.InfiniteTimeSpan)
        registration = token.Register(() -> { let _ = cancelled.TrySetResult(true) })
    }

    internal prop Token CancellationToken -> stop.Token

    internal func Own(wait SdkSessionWait) SdkSessionWait {
        waits.Add(wait)
        return wait
    }

    // Completes when the work does; when the deadline or the caller's token wins, the pending wait is cancelled and
    // the work is left observed.
    internal func WaitAsync(work Task) Task -> FinishAsync(work, nil, Task.WhenAny(work, expired.Task, cancelled.Task))

    // Also ends when the session wait completes first, which before correlation starts means the session disconnected.
    internal func WaitAsync(work Task, wait SdkSessionWait) Task ->
        FinishAsync(work, wait, Task.WhenAny(work, wait.Completion, expired.Task, cancelled.Task))

    private async func FinishAsync(work Task, wait SdkSessionWait?, signal Task) Task {
        await signal.ConfigureAwait(false)
        if work.IsCompleted { return }
        stop.Cancel()
        SdkClientConnection.Observe(work)
        if let session = wait {
            if session.IsCompleted { throw session.DisconnectedError() }
        }
        caller.ThrowIfCancellationRequested()
        throw RpcErrors.SendAndWaitTimeout(milliseconds)
    }

    internal async func DisposeAfterAsync(work Task[AssistantMessageEvent?]) Task[AssistantMessageEvent?] {
        try { return await work.ConfigureAwait(false) }
        finally { Dispose() }
    }

    public func Dispose() {
        registration.Dispose()
        timer.Dispose()
        for wait in waits { wait.Dispose() }
        stop.Dispose()
    }
}

internal shared class SdkSendAndWait {
    internal const CompletionMethod string = "session.sendAndWait"
    internal const MethodNotFound int32 = -32601

    internal func Milliseconds(timeout TimeSpan?) int32 {
        guard let limit = timeout else { return SdkTimeouts.SendAndWaitMilliseconds }
        if limit == Timeout.InfiniteTimeSpan { return Timeout.Infinite }
        if limit <= TimeSpan.Zero || limit.TotalMilliseconds > double(int32.MaxValue) {
            throw ArgumentOutOfRangeException(nameof(timeout))
        }
        return int32(Math.Ceiling(limit.TotalMilliseconds))
    }

    internal func CompletionEventId(data JsonElement?) string? {
        guard let payload = data else { return nil }
        return SdkSessionWait.ReadString(payload, "completionEventId")
    }

    internal func ReadMessageId(result JsonElement, method string) string {
        if result.ValueKind == JsonValueKind.Object {
            if let id = SdkJsonMembers.FindLast(result, "messageId") {
                if id.ValueKind == JsonValueKind.String {
                    if let messageId = id.GetString() {
                        if messageId.Length != 0 { return messageId }
                    }
                }
            }
        }
        throw GalaxyProtocolException("The $method response did not contain a message ID.")
    }

    // Interprets a session.sendAndWait result after its completion event has been drained.
    internal func ReadResponse(result JsonElement, structured bool) AssistantMessageEvent? {
        let messageId = ReadMessageId(result, CompletionMethod)
        if let aborted = SdkJsonMembers.FindLast(result, "aborted") {
            if aborted.ValueKind == JsonValueKind.True { throw GalaxyRunAbortedException() }
        }
        guard let response = SdkJsonMembers.FindLast(result, "response") else { return nil }
        if response.ValueKind == JsonValueKind.Null { return nil }
        var event SessionEvent? = nil
        try { event = response.Deserialize(SessionEventsJsonContext.Default.SessionEvent) }
        catch (JsonException) { }
        catch (InvalidOperationException) { }
        guard let message = event as AssistantMessageEvent else { throw NotRootAssistantMessage() }
        let isRoot = string.IsNullOrEmpty(message.Envelope.AgentId)
        if structured {
            if !isRoot || !string.Equals(message.Data.OriginatingMessageId, messageId, StringComparison.Ordinal) ||
                !SdkSessionWait.Qualifies(message) { return nil }
        } else if !isRoot {
            throw NotRootAssistantMessage()
        }
        return message
    }

    private func NotRootAssistantMessage() GalaxyProtocolException ->
        GalaxyProtocolException("The session.sendAndWait response is not a root assistant.message event.")

    internal func ResponseSchema(type Type, options JsonSerializerOptions) JsonElement {
        let transform = AIJsonSchemaTransformOptions{
            RequireAllProperties: true,
            DisallowAdditionalProperties: true,
            MoveDefaultKeywordToDescription: true
        }
        return AIJsonUtilities.CreateJsonSchema(type, nil, false, nil, options,
            AIJsonSchemaCreateOptions{TransformOptions: transform})
    }

    // A structured run that completes without a qualifying message is a structured-output failure (16 §9.2).
    internal func ReadResult[TResult](message AssistantMessageEvent?, schema JsonElement, options JsonSerializerOptions) TResult {
        guard let final = message else {
            throw StructuredOutputException(nil, NoQualifyingMessage)
        }
        return ReadContent[TResult](final.Data.Content, schema, options)
    }

    internal const NoQualifyingMessage string = "the run completed without a qualifying assistant message"

    // Parses, validates against the generated schema, then converts with the same options; nothing is retried.
    internal func ReadContent[TResult](content string?, schema JsonElement, options JsonSerializerOptions) TResult {
        guard let text = content else { throw StructuredOutputException(nil, "the response has no content") }
        let parsing = JsonDocumentOptions{
            AllowTrailingCommas: options.AllowTrailingCommas,
            CommentHandling: options.ReadCommentHandling,
            MaxDepth: options.MaxDepth
        }
        using let parsed = ParseContent(text, parsing)
        ValidateContent(text, schema, parsed.RootElement)
        var value TResult = default(TResult)
        try {
            guard let info = options.GetTypeInfo(typeof(TResult)) as JsonTypeInfo[TResult] else {
                throw InvalidOperationException("The serializer options cannot describe the result type.")
            }
            value = parsed.RootElement.Deserialize(info)
        } catch (error JsonException) {
            throw StructuredOutputException(text, error.Message, error)
        } catch (error NotSupportedException) {
            throw StructuredOutputException(text, error.Message, error)
        } catch (error InvalidOperationException) {
            throw StructuredOutputException(text, error.Message, error)
        }
        if Object.ReferenceEquals(value, nil) { throw StructuredOutputException(text, "the response is null") }
        return value
    }

    private func ValidateContent(text string, schema JsonElement, value JsonElement) {
        try {
            let problems = SdkJsonSchemaValidator.Validate(schema, value)
            if problems.Count != 0 { throw StructuredOutputException(text, problems.ToArray()) }
        } catch (error InvalidOperationException) {
            // JsonDocument defers decoding escapes such as unpaired surrogates until a string is read.
            throw StructuredOutputException(text, error.Message, error)
        }
    }

    private func ParseContent(text string, options JsonDocumentOptions) JsonDocument {
        try { return JsonDocument.Parse(text, options) }
        catch (error JsonException) { throw StructuredOutputException(text, error.Message, error) }
    }
}
