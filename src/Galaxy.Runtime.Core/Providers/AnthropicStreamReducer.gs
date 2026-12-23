package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Network
import System
import System.Collections.Generic
import System.Text
import System.Text.Json

internal sealed class AnthropicStreamReducer(streamingId string, thinking AnthropicThinkingPolicy? = nil) {
    private let chunks StreamingChunkBuilder = StreamingChunkBuilder(streamingId)
    private let blocks List[AnthropicStreamBlock] = List[AnthropicStreamBlock]()
    private let indexed Dictionary[int32, AnthropicStreamBlock] = Dictionary[int32, AnthropicStreamBlock]()
    private let usage Dictionary[string, JsonElement] = Dictionary[string, JsonElement](StringComparer.Ordinal)
    private var message JsonElement
    private var stopReason JsonElement?
    private var stopSequence JsonElement?
    private var stopDetails JsonElement?
    private var inputTransformations JsonElement?
    private var stopped bool
    private var previousProgress bool?

    internal func Push(frame SseEvent) IReadOnlyList[StreamingChunk] {
        let name = frame.Name
        if frame.Kind == SseEventKind.ApiError { throw JsonException("Anthropic stream returned an API error.") }
        if frame.Kind != SseEventKind.Data || name is not ("message_start" or "message_delta" or "message_stop" or
            "content_block_start" or "content_block_delta" or "content_block_stop") {
            return Array.Empty[StreamingChunk]()
        }
        if stopped { throw JsonException("Anthropic stream produced an event after message_stop.") }
        if name == "message_start" {
            if message.ValueKind != JsonValueKind.Undefined {
                throw JsonException("Anthropic stream produced a second message_start before the previous message_stop.")
            }
            let start = JsonElement.Parse(frame.Data)
            message = start.GetProperty("message")
            if message.ValueKind != JsonValueKind.Object { throw JsonException("Invalid Anthropic message_start.") }
            stopReason = AnthropicResponse.Property(message, "stop_reason")
            stopSequence = AnthropicResponse.Property(message, "stop_sequence")
            stopDetails = AnthropicResponse.Property(message, "stop_details")
            inputTransformations = AnthropicResponse.Property(start, "input_transformations") ??
                AnthropicResponse.Property(message, "input_transformations")
            MergeUsage(AnthropicResponse.Property(message, "usage"), true)
            return chunks.StartMessage()
        }
        if message.ValueKind == JsonValueKind.Undefined {
            throw JsonException("Anthropic stream produced an event before message_start.")
        }
        let data = JsonElement.Parse(frame.Data)
        switch name {
            case "content_block_start": { return StartBlock(data) }
            case "content_block_delta": { return ApplyDelta(FindOpenBlock(data), data.GetProperty("delta")) }
            case "content_block_stop": { return CloseBlock(FindOpenBlock(data)) }
            case "message_delta": {
                let delta = data.GetProperty("delta")
                if delta.TryGetProperty("stop_reason", out let reason) { stopReason = reason }
                if delta.TryGetProperty("stop_sequence", out let stopText) { stopSequence = stopText }
                if delta.TryGetProperty("stop_details", out let details) { stopDetails = details }
                MergeUsage(AnthropicResponse.Property(data, "usage"), false)
            }
            case "message_stop": {
                let tail = List[StreamingChunk]()
                for block in blocks {
                    if !block.Closed {
                        for item in CloseBlock(block) { tail.Add(item) }
                        block.Unclosed = true
                    }
                }
                if let finalChunk = chunks.Complete() { tail.Add(finalChunk) }
                stopped = true
                return tail.AsReadOnly()
            }
        }
        return Array.Empty[StreamingChunk]()
    }

    internal func Finish() AnthropicStreamResult {
        if !stopped { throw JsonException("Anthropic stream produced no assistant message: missing message_stop.") }
        return AnthropicResponse.Normalize(message, blocks, usage, stopReason, stopSequence, stopDetails, inputTransformations)
    }

    private func StartBlock(data JsonElement) IReadOnlyList[StreamingChunk] {
        let index = data.GetProperty("index").GetInt32()
        let block = AnthropicStreamBlock(data.GetProperty("content_block"))
        if index < 0 || !indexed.TryAdd(index, block) { throw JsonException("Invalid or repeated Anthropic content block index.") }
        blocks.Add(block)
        switch block.Kind {
            case "text": { return []StreamingChunk{Visible(block.Text.ToString(), false)} }
            case "thinking": {
                let initial = block.Text.ToString()
                if initial != "" { return []StreamingChunk{Thinking(block, initial)} }
            }
            case "tool_use": { return []StreamingChunk{chunks.Build(true)} }
        }
        return Array.Empty[StreamingChunk]()
    }

    private func FindOpenBlock(data JsonElement) AnthropicStreamBlock {
        if indexed.TryGetValue(data.GetProperty("index").GetInt32(), out let block) && !block.Closed { return block }
        throw JsonException("Anthropic stream refers to a content block that is not open.")
    }

    private func ApplyDelta(block AnthropicStreamBlock, delta JsonElement) IReadOnlyList[StreamingChunk] {
        switch AnthropicResponse.StringValue(delta, "type") {
            case "text_delta" when block.Kind == "text" {
                let text = delta.GetProperty("text").GetString()!!
                let _ = block.Text.Append(text)
                block.Changed = true
                return []StreamingChunk{Visible(text, false)}
            }
            case "thinking_delta" when block.Kind == "thinking" {
                let text = delta.GetProperty("thinking").GetString()!!
                let _ = block.Text.Append(text)
                block.Changed = true
                return []StreamingChunk{Thinking(block, text)}
            }
            case "signature_delta" when block.Kind == "thinking" {
                block.Signature = delta.GetProperty("signature")
                block.Changed = true
            }
            case "citations_delta" when block.Kind == "text" {
                block.Citations.Add(delta.GetProperty("citation"))
                block.Changed = true
            }
            case "input_json_delta" when block.Kind is ("tool_use" or "server_tool_use") {
                let part = delta.GetProperty("partial_json").GetString()!!
                block.HasInputDelta = true
                let _ = block.Input.Append(part)
                if let call = block.Tool {
                    return []StreamingChunk{chunks.Build(true, toolCallDeltas: []ToolCallDelta{
                        ToolCallDelta(call.Id, part, call.Input.Name, StreamToolType.Function)
                    })}
                }
            }
        }
        return Array.Empty[StreamingChunk]()
    }

    private func CloseBlock(block AnthropicStreamBlock) IReadOnlyList[StreamingChunk] {
        block.Closed = true
        if let tool = block.Tool {
            let raw = if block.HasInputDelta { block.Input.ToString() } else { block.InitialInput?.GetRawText() ?? "" }
            let checked = ToolArguments.Check(tool with { Input = FunctionInput(tool.Input.Name, raw) }, ClientKind.Anthropic)
            block.Checked = checked
            block.Salvaged = checked.Status != ToolArgumentStatus.Ready || (!block.HasInputDelta &&
                (block.InitialInput == nil || block.InitialInput?.GetPropertyCount() == 0))
        } else if block.Kind == "server_tool_use" && block.HasInputDelta {
            let checked = ToolArguments.Check(ToolCall("", FunctionInput("", block.Input.ToString())), ClientKind.Anthropic)
            if checked.Failure == nil && checked.Call.Input is FunctionInput function {
                block.ServerInput = function.Arguments
            }
        }
        if block.Kind == "thinking" && thinking?.DisplayUpdates == true {
            let text = block.Text.ToString()
            block.Interruption = thinking?.IsInterruption(text) == true
            if !block.Interruption && !block.ShowingProgress && text != "" {
                return []StreamingChunk{Visible(text, true, tokenEvent: false)}
            }
        }
        return Array.Empty[StreamingChunk]()
    }

    private func Thinking(block AnthropicStreamBlock, fragment string) StreamingChunk {
        if thinking?.DisplayUpdates != true { return chunks.Build(true, reasoningContent: fragment) }
        if block.ShowingProgress { return Visible(fragment, true) }
        // Only a prefix of the sentinel needs buffering. A mismatch releases the whole prefix once.
        let text = block.Text.ToString()
        if AnthropicThinkingPolicy.InterruptionSentinel.StartsWith(text, StringComparison.Ordinal) { return chunks.Build(true) }
        block.ShowingProgress = true
        return Visible(text, true)
    }

    private func Visible(text string, progress bool, tokenEvent bool = true) StreamingChunk {
        if text == "" { return chunks.Build(tokenEvent) }
        let separator = if let previous = previousProgress { previous != progress } else { false }
        previousProgress = progress
        return chunks.Build(tokenEvent, content: if separator { "\n\n" + text } else { text })
    }

    private func MergeUsage(update JsonElement?, initial bool) {
        if let data = update {
            for property in data.EnumerateObject() {
                let key = property.Name
                if key == "iterations" { continue }
                if initial || key == "output_tokens" || (property.Value.ValueKind != JsonValueKind.Null &&
                    key is ("input_tokens" or "cache_creation_input_tokens" or "cache_read_input_tokens" or
                            "server_tool_use" or "output_tokens_details")) {
                    usage[key] = property.Value
                }
            }
        }
    }
}

internal sealed class AnthropicStreamBlock(raw JsonElement) {
    internal let Raw JsonElement = raw
    internal let Kind string = raw.GetProperty("type").GetString()!!
    internal let Text StringBuilder = StringBuilder(AnthropicResponse.StringValue(raw, "thinking") ??
        AnthropicResponse.StringValue(raw, "text") ?? "")
    internal let InitialInput JsonElement? = AnthropicResponse.Property(raw, "input")
    internal let Input StringBuilder = StringBuilder()
    internal let Citations List[JsonElement] = List[JsonElement]()
    internal let Tool ToolCall? = if AnthropicResponse.StringValue(raw, "type") == "tool_use" {
        ToolCall(raw.GetProperty("id").GetString()!!, FunctionInput(raw.GetProperty("name").GetString()!!, "{}"))
    } else { nil }
    internal var Checked CheckedToolCall?
    internal var ServerInput string?
    internal var Signature JsonElement?
    internal var Changed bool
    internal var HasInputDelta bool
    internal var Closed bool
    internal var Unclosed bool
    internal var Salvaged bool
    internal var ShowingProgress bool
    internal var Interruption bool
}
