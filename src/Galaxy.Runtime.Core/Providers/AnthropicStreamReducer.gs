package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Network
import Galaxy.Base.Redaction
import System
import System.Collections.Generic
import System.Globalization
import System.Text
import System.Text.Json

internal sealed class AnthropicStreamReducer(streamingId string, thinking AnthropicThinkingPolicy? = nil,
                                            redaction RedactionFilter? = nil, offeredTools JsonElement = default(JsonElement),
                                            builtinToolNames IReadOnlySet[string]? = nil,
                                            deferSchemaValidation bool = false) {
    private let chunks StreamingChunkBuilder = StreamingChunkBuilder(streamingId)
    private let blocks List[AnthropicStreamBlock] = List[AnthropicStreamBlock]()
    private let indexed Dictionary[int32, AnthropicStreamBlock] = Dictionary[int32, AnthropicStreamBlock]()
    private let usage Dictionary[string, JsonElement] = Dictionary[string, JsonElement](StringComparer.Ordinal)
    private var message JsonElement
    private var stopReason JsonElement?
    private var stopSequence JsonElement?
    private var stopDetails JsonElement?
    private var refusal string?
    private var inputTransformations JsonElement?
    private var stopped bool
    private var previousProgress bool?
    private var lastBlockIndex int32 = -1

    internal prop IsStopped bool -> stopped
    internal prop ReportedFinishReason string? {
        get {
            if let reason = stopReason {
                if reason.ValueKind == JsonValueKind.String {
                    try { return AnthropicResponse.FinishReason(reason.GetString()) }
                    catch (InvalidOperationException) { return nil }
                }
            }
            return nil
        }
    }

    internal func ReportedUsage() ProviderReportedUsage ->
        AnthropicResponse.ReadReportedUsage(key -> if usage.TryGetValue(key, out let value) { value } else { nil }, false)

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
            refusal = AnthropicResponse.StringValue(message, "refusal")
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
                refusal = AnthropicResponse.StringValue(delta, "refusal") ?? refusal
                if data.TryGetProperty("input_transformations", out let transformations) {
                    inputTransformations = transformations
                } else if delta.TryGetProperty("input_transformations", out let update) {
                    inputTransformations = update
                }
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
        // Validate the whole response before repairing any tools, including valid siblings.
        for block in blocks {
            if block.Kind == "tool_use" && block.Tool == nil { throw MissingToolCallIdException() }
        }
        for block in blocks { PrepareTool(block) }
        return AnthropicResponse.Normalize(message, blocks, usage, stopReason, stopSequence, stopDetails,
            inputTransformations, refusal, ValidateOffered)
    }

    private func StartBlock(data JsonElement) IReadOnlyList[StreamingChunk] {
        let index = data.GetProperty("index").GetInt32()
        if index <= lastBlockIndex { throw JsonException("Anthropic content blocks must start in ascending index order.") }
        let block = AnthropicStreamBlock(data.GetProperty("content_block"))
        let boundary = blocks.Count > 0 &&
            AnthropicResponse.StartsReasoningChunk(blocks[blocks.Count - 1].Kind, block.Kind)
        lastBlockIndex = index
        indexed.Add(index, block)
        blocks.Add(block)
        if !boundary { return StartBlockContent(block) }
        let started = chunks.StartMessage(chunkBoundary: true)
        let output = StartBlockContent(block)
        let split = List[StreamingChunk](started.Count + output.Count)
        for item in started { split.Add(item) }
        for item in output { split.Add(item) }
        return split.AsReadOnly()
    }

    private func StartBlockContent(block AnthropicStreamBlock) IReadOnlyList[StreamingChunk] {
        switch block.Kind {
            case "text": {
                let initial = AnthropicResponse.Property(block.Raw, "text")
                let text = if let part = initial {
                    if part.ValueKind == JsonValueKind.String { block.AppendText(part) } else { "" }
                } else { "" }
                return []StreamingChunk{Visible(text, false)}
            }
            case "thinking": {
                if let initial = AnthropicResponse.Property(block.Raw, "thinking") {
                    let text = block.AppendThinking(initial)
                    if text != "" { return []StreamingChunk{Thinking(block, text)} }
                }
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
                let text = block.AppendText(delta.GetProperty("text"))
                block.Changed = true
                return []StreamingChunk{Visible(text, false)}
            }
            case "thinking_delta" when block.Kind == "thinking" {
                let text = block.AppendThinking(delta.GetProperty("thinking"))
                block.Changed = true
                return []StreamingChunk{Thinking(block, text)}
            }
            case "signature_delta" when block.Kind == "thinking" {
                if block.Signature == nil {
                    block.Signature = StringBuilder()
                    if let initial = AnthropicResponse.Property(block.Raw, "signature") {
                        let _ = block.AppendRawString(block.Signature!!, initial)
                    }
                }
                let _ = block.AppendRawString(block.Signature!!, delta.GetProperty("signature"))
                block.Changed = true
            }
            case "citations_delta" when block.Kind == "text" {
                block.Citations.Add(delta.GetProperty("citation"))
                block.Changed = true
            }
            case "input_json_delta" when block.Kind is ("tool_use" or "server_tool_use") {
                let part = block.AppendInput(delta.GetProperty("partial_json"))
                block.HasInputDelta = true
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
        let tail = block.FlushText()
        if block.Kind == "text" && tail != "" {
            return []StreamingChunk{Visible(tail, false, false)}
        }
        if block.Kind == "thinking" {
            let text = block.Text.ToString()
            block.Interruption = text == AnthropicThinkingPolicy.InterruptionSentinel
            let remaining = if block.ShowingThinking { tail } else { text }
            if !block.Interruption && remaining != "" { return []StreamingChunk{DisplayThinking(remaining, false)} }
        }
        return Array.Empty[StreamingChunk]()
    }

    private func PrepareTool(block AnthropicStreamBlock) {
        if let tool = block.Tool {
            let raw = if block.HasInputDelta { block.Input.ToString() } else { block.InitialInput?.GetRawText() ?? "" }
            let missing = tool.Input.Name == ""
            let original = if missing { RedactDiagnostic(raw) } else { raw }
            let call = if missing {
                tool with { Input = FunctionInput("invalid_tool_call", "{}"),
                    PrecomputedFailure = ToolArguments.MissingNameFailure(original), MissingName = true }
            } else { tool with { Input = FunctionInput(tool.Input.Name, raw) } }
            block.RawArguments = original
            block.Checked = RedactToolFailure(block, ToolArguments.Check(call, ClientKind.Anthropic))
        } else if block.Kind == "server_tool_use" && block.HasInputDelta {
            let checked = ToolArguments.Check(ToolCall("", FunctionInput("", block.Input.ToString())), ClientKind.Anthropic)
            if checked.Failure == nil && checked.Call.Input is FunctionInput function {
                block.ServerInput = function.Arguments
            }
        }
    }

    private func ValidateOffered(block AnthropicStreamBlock, parsed CheckedToolCall) CheckedToolCall {
        if parsed.Failure != nil { return parsed }
        return RedactToolFailure(block, if deferSchemaValidation { parsed }
            else { ToolArguments.CheckOffered(parsed, offeredTools, builtinToolNames) })
    }

    private func RedactToolFailure(block AnthropicStreamBlock, checked CheckedToolCall) CheckedToolCall {
        if let error = checked.ArgumentError {
            let detail = RedactDiagnostic(error)
            let arguments = RedactDiagnostic(block.RawArguments)
            let failure = checked.Failure!!
            block.RawArguments = arguments
            return checked with { ArgumentError = detail,
                Failure = failure with { Content = TextContent(ToolArguments.AnthropicInputFailure(arguments, detail)) } }
        }
        return checked
    }

    private func RedactDiagnostic(raw string) string {
        var pending char = '\0'
        let complete = StreamingChunkBuilder.CompleteScalars(raw, ref pending) ?? ""
        let safe = complete + (StreamingChunkBuilder.TakeReplacement(ref pending) ?? "")
        return (redaction ?? RedactionFilter(TimeProvider.System)).RedactLogText(safe)
    }

    private func Thinking(block AnthropicStreamBlock, fragment string?) StreamingChunk {
        if block.ShowingThinking { return DisplayThinking(fragment, true) }
        // Only a prefix of the sentinel needs buffering. A mismatch releases the whole prefix once.
        let text = block.Text.ToString()
        if AnthropicThinkingPolicy.InterruptionSentinel.StartsWith(text, StringComparison.Ordinal) { return chunks.Build(true) }
        block.ShowingThinking = true
        return DisplayThinking(text, true)
    }

    private func DisplayThinking(text string?, tokenEvent bool) StreamingChunk ->
        if thinking?.DisplayUpdates == true { Visible(text ?? "", true, tokenEvent) }
        else { chunks.Build(tokenEvent, reasoningContent: text) }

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
                            "cache_creation" or "server_tool_use" or "output_tokens_details" or "cost")) {
                    usage[key] = property.Value
                }
            }
        }
    }
}

internal sealed class AnthropicStreamBlock(raw JsonElement) {
    internal let Raw JsonElement = raw
    internal let Kind string = AnthropicResponse.FindProperty(raw, "type")?.GetString()
        ?? throw JsonException("Invalid Anthropic content block type.")
    internal let Text StringBuilder = StringBuilder()
    internal let RawThinking StringBuilder = StringBuilder()
    internal let InitialInput JsonElement? = AnthropicResponse.FindProperty(raw, "input")
    internal let Input StringBuilder = StringBuilder()
    internal let Citations List[JsonElement] = List[JsonElement]()
    internal let Tool ToolCall? = if AnthropicResponse.StringValue(raw, "type") == "tool_use" {
        let id = AnthropicResponse.StringValue(raw, "id")
        if string.IsNullOrEmpty(id) { nil } else {
            let name = if let value = AnthropicResponse.Property(raw, "name") {
                if value.ValueKind != JsonValueKind.String { throw JsonException("Invalid Anthropic tool name.") }
                value.GetString()!!
            } else { "" }
            ToolCall(id, FunctionInput(name, "{}"))
        }
    } else { nil }
    internal var Checked CheckedToolCall?
    internal var ServerInput string?
    internal var Signature StringBuilder?
    internal var Changed bool
    internal var HasInputDelta bool
    internal var Closed bool
    internal var Unclosed bool
    internal var RawArguments string = ""
    internal prop MissingInput bool ->
        Input.Length == 0 && (InitialInput == nil ||
            (InitialInput?.ValueKind == JsonValueKind.Object && InitialInput?.GetPropertyCount() == 0))
    internal var ShowingThinking bool
    internal var Interruption bool
    private var pendingText char = '\0'

    private func RawString(fragment JsonElement) string {
        if fragment.ValueKind != JsonValueKind.String { throw JsonException("Invalid Anthropic string fragment.") }
        return fragment.GetRawText()
    }

    internal func AppendRawString(target StringBuilder, fragment JsonElement) string {
        let json = RawString(fragment)
        let _ = target.Append(json, 1, json.Length - 2)
        return json
    }

    internal func AppendText(fragment JsonElement) string {
        let decoded = DecodeString(RawString(fragment))
        let part = AppendTextScalars(decoded)
        if part != decoded { Changed = true }
        return part ?? ""
    }

    internal func AppendThinking(fragment JsonElement) string? ->
        AppendTextScalars(DecodeString(AppendRawString(RawThinking, fragment)))

    internal func AppendInput(fragment JsonElement) string {
        let part = DecodeString(RawString(fragment))
        let _ = Input.Append(part)
        return part
    }

    internal func FlushText() string {
        if let tail = StreamingChunkBuilder.TakeReplacement(ref pendingText) {
            let _ = Text.Append(tail)
            return tail
        }
        return ""
    }

    private func AppendTextScalars(decoded string) string? {
        let part = StreamingChunkBuilder.CompleteScalars(decoded, ref pendingText)
        let _ = Text.Append(part)
        return part
    }

    private func DecodeString(json string) string {
        let decoded = StringBuilder()
        // Decode code units independently so surrogate pairs can span provider fragments.
        for var i = 1; i < json.Length - 1; i++ {
            if json[i] != '\\' {
                let _ = decoded.Append(json[i])
                continue
            }
            i++
            let ch = switch json[i] {
                case 'u': {
                    let unit = int32.Parse(json.Substring(i + 1, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture)
                    i += 4
                    char(unit)
                }
                case 'n': '\n'
                case 'r': '\r'
                case 't': '\t'
                case 'b': '\b'
                case 'f': '\f'
                default: json[i]
            }
            let _ = decoded.Append(ch)
        }
        return decoded.ToString()
    }
}
