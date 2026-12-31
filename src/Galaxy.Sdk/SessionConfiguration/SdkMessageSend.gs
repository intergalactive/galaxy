package Galaxy.Sdk

import Galaxy.Base.Protocol
import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class SdkMessageSend {
    internal const WrappedResponseSchemaFeature string = "sendResponseSchemaEnvelope"
    private let documentOptions JsonDocumentOptions = JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth}
    internal func Parameters(id string, options MessageOptions, typedSchema JsonElement? = nil) JsonElement {
        if options == nil { throw ArgumentNullException(nameof(options)) }
        if options.Prompt == nil { throw ArgumentException("A prompt is required.", nameof(options)) }
        ValidateSchemaOptions(options, typedSchema != nil)
        let mode = options.Mode
        let responseFormat = if let schema = typedSchema ?? options.ResponseSchema {
            if schema.ValueKind != JsonValueKind.Object {
                throw ArgumentException("A response schema must be a JSON object.", nameof(options))
            }
            SendResponseFormat{JsonSchema: ResponseSchema(schema)}
        } else { nil }
        let activity = Activity.Current
        let w3c = if activity != nil && activity.IdFormat == ActivityIdFormat.W3C { activity } else { nil }
        let args = SessionSendParams{
            SessionId: id,
            Prompt: options.Prompt,
            DisplayPrompt: options.DisplayPrompt,
            ClientTurnId: options.ClientTurnId,
            Prepend: options.Prepend,
            Wait: options.Wait,
            RequiredTool: options.RequiredTool,
            ResponseFormat: responseFormat,
            Traceparent: options.Traceparent ?? w3c?.Id,
            Tracestate: options.Tracestate ?? w3c?.TraceStateString
        }
        if let headers = options.RequestHeaders {
            let copy = Dictionary[string, string](StringComparer.Ordinal)
            for entry in headers { copy.Add(entry.Key, entry.Value) }
            args.RequestHeaders = copy
        }
        if let attachments = options.Attachments { args.Attachments = List[SendAttachment](attachments) }
        if mode != nil { args.Mode = OptionalSessionSendParamsMode(SendDeliveryMode(mode)) }
        if let agentMode = options.AgentMode { args.AgentMode = SendRpcRequestAgentMode(agentMode) }
        if let effort = options.ReasoningEffort { args.ReasoningEffort = SendReasoningEffort(effort) }
        let payload = JsonSerializer.SerializeToElement(args, RpcJsonContext.Default.SessionSendParams)
        return if args.Attachments == nil { payload } else { StripTaggedFilesEntries(payload) }
    }

    internal func ValidateSchemaOptions(options MessageOptions, typed bool) {
        let hasExplicitSchema = options.ResponseSchema != nil
        if typed && hasExplicitSchema {
            throw ArgumentException("A typed result cannot be combined with a response schema.", nameof(options))
        }
        if typed || hasExplicitSchema {
            if options.Mode is SendDeliveryMode.Immediate or SendDeliveryMode.Interrupt {
                throw ArgumentException("A response schema cannot be used with immediate or interrupt mode.", nameof(options))
            }
        }
    }

    internal async func SendAsync(rpc SdkRpcRequests, parameters JsonElement, token CancellationToken) Task[string] {
        let timeout = if parameters.TryGetProperty("wait", out let wait) && wait.ValueKind == JsonValueKind.True {
            Timeout.Infinite
        } else { SdkTimeouts.SendAndWaitMilliseconds }
        let result = await rpc.CallAsync("session.send", parameters, token, timeout,
            wrappedResponseSchema: parameters.TryGetProperty("responseFormat", out _)).ConfigureAwait(false)
        guard let id = SdkJsonMembers.FindLast(result, "messageId") else {
            throw GalaxyProtocolException("The session.send response did not contain a message ID.")
        }
        if id.ValueKind == JsonValueKind.String {
            if let messageId = id.GetString() {
                if messageId.Length != 0 { return messageId }
            }
        }
        throw GalaxyProtocolException("The session.send response did not contain a message ID.")
    }

    private func ResponseSchema(schema JsonElement) JsonElement {
        using let buffer = MemoryStream()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WriteString("name", "response")
        writer.WriteBoolean("strict", true)
        writer.WritePropertyName("schema")
        schema.WriteTo(writer)
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.ToArray(), documentOptions)
    }

    private func StripTaggedFilesEntries(payload JsonElement) JsonElement {
        let attachments = payload.GetProperty("attachments")
        var rewrite = false
        for item in attachments.EnumerateArray() {
            if IsPathAttachment(item) && item.TryGetProperty("taggedFilesEntry", out let _) {
                rewrite = true
                break
            }
        }
        if !rewrite { return payload }

        using let buffer = MemoryStream()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        for property in payload.EnumerateObject() {
            if property.Name != "attachments" {
                property.WriteTo(writer)
                continue
            }
            writer.WriteStartArray("attachments")
            for item in attachments.EnumerateArray() {
                if !IsPathAttachment(item) {
                    item.WriteTo(writer)
                    continue
                }
                writer.WriteStartObject()
                for field in item.EnumerateObject() {
                    if field.Name != "taggedFilesEntry" { field.WriteTo(writer) }
                }
                writer.WriteEndObject()
            }
            writer.WriteEndArray()
        }
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.ToArray(), documentOptions)
    }

    private func IsPathAttachment(item JsonElement) bool ->
        item.ValueKind == JsonValueKind.Object && item.TryGetProperty("type", out let kind) &&
            kind.ValueKind == JsonValueKind.String && (kind.GetString() is "file" or "directory")
}
