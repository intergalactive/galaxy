package Galaxy.Runtime.Replay

import Galaxy.Base.Replay
import System
import System.Buffers
import System.Collections.Generic
import System.Text
import System.Text.Encodings.Web
import System.Text.Json
import System.Text.Json.Nodes

internal sealed class AnthropicReplyRenderer(freshId Func[string]) : IReplayReplyRenderer {
    private const Json string = "application/json"
    private const Sse string = "text/event-stream"
    private let jsonOptions JsonWriterOptions = JsonWriterOptions{Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping}

    shared {
        internal func Register(renderers IDictionary[string, IReplayReplyRenderer]) ->
            renderers.Add("anthropic", AnthropicReplyRenderer(() -> Guid.NewGuid().ToString("N")))
    }

    public func Render(reply RecordedMessage, context ReplayReplyContext) ReplayWireReply {
        let expansion = ReplayReplyExpansion(context.Mappings)
        let content = expansion.JsonOrText(reply.Content)
        let reasoning = if let text = reply.Reasoning { expansion.Text(text) } else { nil }
        let calls = GC.AllocateArray[RecordedToolCall](reply.ToolCalls.Length)
        for i in 0 ... calls.Length {
            let call = reply.ToolCalls[i]
            let payload = if call.Kind == RecordedToolCallKind.Custom {
                let input = JsonObject()
                input["input"] = JsonValue.Create(expansion.Text(call.Payload))
                ReplayJson.WriteCompact(input)
            } else { expansion.FunctionArguments(call.Name, call.Payload) }
            calls[i] = call with { Name = expansion.ToolName(call.Name), Payload = payload }
        }
        let resolved = if calls.Length == 0 { calls } else {
            (context.Conversation ?? ReplayReplyConversation()).ResolveCalls(calls, context.Mappings.Normalization.ToolCallIds,
                context.IdStyle, "toolu_", freshId)
        }
        let id = "msg_" + freshId()
        let stop = switch reply.FinishReason {
            case RecordedFinishReason.Length: "max_tokens"
            case RecordedFinishReason.ToolCalls: "tool_use"
            default: "end_turn"
        }
        let bytes = ArrayBufferWriter[byte]()
        if context.Stream {
            Stream(bytes, id, context.WireModel, content, reasoning, resolved, stop, reply.Usage)
        } else {
            using let writer = Utf8JsonWriter(bytes, jsonOptions)
            WriteMessage(writer, id, context.WireModel, content, reasoning, resolved, stop, reply.Usage)
            writer.Flush()
        }
        return ReplayWireReply(200, if context.Stream { Sse } else { Json }, bytes.WrittenSpan.ToArray())
    }

    public func RenderError(error ErrorReply, mappings ReplayRenderMappings) ReplayWireReply {
        let bytes = ArrayBufferWriter[byte]()
        using let writer = Utf8JsonWriter(bytes, jsonOptions)
        writer.WriteStartObject()
        writer.WriteString("type", "error")
        writer.WriteStartObject("error")
        writer.WriteString("type", error.Code)
        writer.WriteString("message", ReplayReplyExpansion(mappings).Text(error.Message))
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return ReplayWireReply(error.Status, Json, bytes.WrittenSpan.ToArray(), ReplayReplyDeltas.RetryAfter(error.RetryAfter))
    }

    private func Stream(bytes ArrayBufferWriter[byte], id string, model string, content string, reasoning string?,
                        calls []RecordedToolCall, stop string, usage RecordedUsage?) {
        Event(bytes, "message_start", writer -> {
            writer.WritePropertyName("message")
            WriteMessage(writer, id, model, "", nil, Array.Empty[RecordedToolCall](), nil, usage)
        })
        var index = 0
        if let text = reasoning {
            TextEvents(bytes, index, "thinking", text)
            index++
        }
        if content != "" {
            TextEvents(bytes, index, "text", content)
            index++
        }
        for call in calls {
            StartBlock(bytes, index, writer -> WriteToolBlock(writer, call, false))
            Delta(bytes, index, "input_json_delta", "partial_json", call.Payload)
            StopBlock(bytes, index)
            index++
        }
        Event(bytes, "message_delta", writer -> {
            writer.WriteStartObject("delta")
            WriteStop(writer, stop)
            writer.WriteEndObject()
            if let value = usage { WriteUsage(writer, value, false, true) }
        })
        Event(bytes, "message_stop", _ -> {})
    }

    private func WriteMessage(writer Utf8JsonWriter, id string, model string, content string, reasoning string?,
                              calls []RecordedToolCall, stop string?, usage RecordedUsage?) {
        writer.WriteStartObject()
        writer.WriteString("id", id)
        writer.WriteString("type", "message")
        writer.WriteString("role", "assistant")
        writer.WriteString("model", model)
        writer.WriteStartArray("content")
        if let text = reasoning { WriteTextBlock(writer, "thinking", text) }
        if content != "" { WriteTextBlock(writer, "text", content) }
        for call in calls { WriteToolBlock(writer, call, true) }
        writer.WriteEndArray()
        WriteStop(writer, stop)
        if let value = usage { WriteUsage(writer, value, true, stop != nil) }
        writer.WriteEndObject()
    }

    private func WriteStop(writer Utf8JsonWriter, stop string?) {
        writer.WriteString("stop_reason", stop)
        writer.WriteNull("stop_sequence")
    }

    private func WriteUsage(writer Utf8JsonWriter, usage RecordedUsage, input bool, output bool) {
        writer.WriteStartObject("usage")
        if input {
            // Recordings count cache tokens in input; Messages reports uncached input separately.
            if usage.CacheReadTokens < 0 || usage.CacheWriteTokens < 0 || usage.InputTokens < usage.CacheReadTokens ||
                usage.InputTokens - usage.CacheReadTokens < usage.CacheWriteTokens {
                throw ArgumentException("Invalid recorded input and cache token counts.")
            }
            writer.WriteNumber("input_tokens", usage.InputTokens - usage.CacheReadTokens - usage.CacheWriteTokens)
            writer.WriteNumber("cache_read_input_tokens", usage.CacheReadTokens)
            writer.WriteNumber("cache_creation_input_tokens", usage.CacheWriteTokens)
        }
        if output {
            writer.WriteNumber("output_tokens", usage.OutputTokens)
            writer.WriteStartObject("output_tokens_details")
            writer.WriteNumber("thinking_tokens", usage.ReasoningTokens)
            writer.WriteEndObject()
            if let cost = usage.CostUsd { writer.WriteNumber("cost", cost) }
        }
        writer.WriteEndObject()
    }

    private func TextEvents(bytes ArrayBufferWriter[byte], index int32, kind string, text string) {
        StartBlock(bytes, index, writer -> WriteTextBlock(writer, kind, ""))
        for part in ReplayReplyDeltas.Split(text) { Delta(bytes, index, kind + "_delta", kind, part) }
        StopBlock(bytes, index)
    }

    private func WriteTextBlock(writer Utf8JsonWriter, kind string, text string) {
        writer.WriteStartObject()
        writer.WriteString("type", kind)
        writer.WriteString(kind, text)
        writer.WriteEndObject()
    }

    private func WriteToolBlock(writer Utf8JsonWriter, call RecordedToolCall, buffered bool) {
        writer.WriteStartObject()
        writer.WriteString("type", "tool_use")
        writer.WriteString("id", call.Id)
        writer.WriteString("name", call.Name)
        writer.WritePropertyName("input")
        writer.WriteRawValue(if buffered { call.Payload } else { "{}" })
        writer.WriteEndObject()
    }

    private func StartBlock(bytes ArrayBufferWriter[byte], index int32, block Action[Utf8JsonWriter]) ->
        Event(bytes, "content_block_start", writer -> {
            writer.WriteNumber("index", index)
            writer.WritePropertyName("content_block")
            block(writer)
        })

    private func Delta(bytes ArrayBufferWriter[byte], index int32, kind string, key string, value string) ->
        Event(bytes, "content_block_delta", writer -> {
            writer.WriteNumber("index", index)
            writer.WriteStartObject("delta")
            writer.WriteString("type", kind)
            writer.WriteString(key, value)
            writer.WriteEndObject()
        })

    private func StopBlock(bytes ArrayBufferWriter[byte], index int32) ->
        Event(bytes, "content_block_stop", writer -> writer.WriteNumber("index", index))

    private func Event(bytes ArrayBufferWriter[byte], name string, fields Action[Utf8JsonWriter]) {
        bytes.Write(Encoding.UTF8.GetBytes("event: $name\ndata: "))
        using let writer = Utf8JsonWriter(bytes, jsonOptions)
        writer.WriteStartObject()
        writer.WriteString("type", name)
        fields(writer)
        writer.WriteEndObject()
        writer.Flush()
        bytes.Write(Encoding.UTF8.GetBytes("\n\n"))
    }
}
