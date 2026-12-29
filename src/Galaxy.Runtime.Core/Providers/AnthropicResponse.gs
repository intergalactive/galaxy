package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import System
import System.Buffers
import System.Collections.Generic
import System.Text
import System.Text.Json

internal data class AnthropicStreamResult(WireResponse JsonElement, Completion CanonicalCompletion,
                                         ToolChecks IReadOnlyList[CheckedToolCall], RunnableTools IReadOnlyList[ToolCall],
                                         ToolFailures IReadOnlyList[CanonicalMessage],
                                         ToolMetadata IReadOnlyList[AnthropicToolMetadata],
                                         Chunks IReadOnlyList[CompletionChoice]? = nil)

internal data class AnthropicToolMetadata(Name string, RawArguments string?, ArgumentsTruncated bool)

internal sealed class MissingToolCallIdException : JsonException(InterfaceStrings.Format(StringKeys.S05_034)) {}

internal class AnthropicResponse {
    shared {
        private const SalvagedIds string = "galaxy_salvaged_tool_input_ids"
        // The response object, content array, and content block wrap the tool input.
        private const ResponseNesting int32 = Limits.MaxJsonNestingDepth + 3

        internal func Normalize(message JsonElement, blocks IReadOnlyList[AnthropicStreamBlock],
                                usage IReadOnlyDictionary[string, JsonElement], stopReason JsonElement?,
                                stopSequence JsonElement?, stopDetails JsonElement?, inputTransformations JsonElement?,
                                refusal string?, validateOffered Func[AnthropicStreamBlock, CheckedToolCall, CheckedToolCall])
                                AnthropicStreamResult {
            let reason = if let value = stopReason { value.GetString() } else { nil }
            let finish = FinishReason(reason)
            let atLimit = finish == "length"
            let interrupted = blocks.Count != 0 && blocks[blocks.Count - 1].Interruption
            var terminal AnthropicStreamBlock? = nil
            for block in blocks {
                if !block.Interruption { terminal = block }
            }
            let salvagedIds = List[string]()
            let text = StringBuilder()
            let reasoning = StringBuilder()
            let thinking = List[JsonElement]()
            let ordered = List[JsonElement]()
            let wireBlocks = List[JsonElement]()
            let calls = List[ToolCall]()
            let runnable = List[ToolCall]()
            let checks = List[CheckedToolCall]()
            let failures = List[CanonicalMessage]()
            let metadata = List[AnthropicToolMetadata]()
            var native = false
            for block in blocks {
                var call = block.Checked
                let name = block.Tool?.Input.Name
                let missing = name == ""
                let terminalIncomplete = call != nil && block == terminal && (block.Unclosed || call.AddedClosingDelimiter ||
                    (interrupted && (block.MissingInput || call.Status == ToolArgumentStatus.Repaired)))
                let incomplete = terminalIncomplete || (block.Unclosed && atLimit)
                let truncated = atLimit && incomplete && !missing
                if call != nil && !truncated { call = validateOffered(block, call) }
                let wireBlock = WriteBlock(block, call)
                wireBlocks.Add(wireBlock)
                var canonicalBlock = wireBlock
                if call != nil {
                    if incomplete && !missing { salvagedIds.Add(call.Call.Id) }
                    if truncated {
                        call = ToolArguments.Check(call.Call, ClientKind.Anthropic, true)
                        canonicalBlock = WriteBlock(block, call)
                    } else if missing {
                        canonicalBlock = WriteBlock(block, call, call.Call.Input.Name)
                    }
                    let suppressed = interrupted && terminalIncomplete && call.Failure == nil
                    if suppressed {
                        call = call with { Call = call.Call with { ExecutionSuppressed = true } }
                    }
                    metadata.Add(AnthropicToolMetadata(name!!, if truncated || call.Failure != nil { block.RawArguments } else { nil }, truncated))
                    checks.Add(call)
                    calls.Add(call.Call)
                    if let failure = call.Failure { failures.Add(failure) }
                    else if !suppressed { runnable.Add(call.Call) }
                }
                ordered.Add(canonicalBlock)
                switch block.Kind {
                    case "text": {
                        let _ = text.Append(block.Text)
                        native = native || Property(wireBlock, "citations")?.GetArrayLength() > 0
                    }
                    case "thinking" or "redacted_thinking": {
                        thinking.Add(wireBlock)
                        if block.Kind == "thinking" && !block.Interruption { let _ = reasoning.Append(block.Text) }
                        native = true
                    }
                    case "tool_use": native = true
                    default: native = true
                }
            }
            let wire = Render(writer -> {
                writer.WriteStartObject()
                for property in message.EnumerateObject() {
                    if property.Name is ("content" or "usage" or "stop_reason" or "stop_sequence" or "stop_details" or
                        "input_transformations" or "refusal" or SalvagedIds) {
                        continue
                    }
                    writer.WritePropertyName(property.Name)
                    Raw(writer, property.Value)
                }
                writer.WriteStartArray("content")
                for block in wireBlocks { Raw(writer, block) }
                writer.WriteEndArray()
                WriteProperty(writer, "stop_reason", stopReason)
                WriteProperty(writer, "stop_sequence", stopSequence)
                WriteProperty(writer, "stop_details", stopDetails)
                WriteProperty(writer, "input_transformations", inputTransformations)
                if refusal != nil { writer.WriteString("refusal", refusal) }
                if usage.Count != 0 {
                    writer.WriteStartObject("usage")
                    for entry in usage { WriteProperty(writer, entry.Key, entry.Value) }
                    writer.WriteEndObject()
                }
                if salvagedIds.Count != 0 {
                    writer.WriteStartArray(SalvagedIds)
                    for id in salvagedIds { writer.WriteStringValue(id) }
                    writer.WriteEndArray()
                }
                writer.WriteEndObject()
            })
            let visible = if text.Length == 0 && calls.Count == 0 && finish == "content_filter" {
                let fallback = CompletionPostProcessing.FilteredText(refusal)
                if native { ordered.Add(TextBlock(fallback)) }
                fallback
            } else { text.ToString() }
            let assistant = CanonicalMessage(MessageRole.Assistant,
                if visible == "" { nil } else { TextContent(visible) },
                ToolCalls: if calls.Count == 0 { nil } else { calls.AsReadOnly() },
                ReasoningText: if reasoning.Length == 0 { nil } else { reasoning.ToString() },
                Refusal: refusal,
                ReasoningBlocks: if native {
                    ReasoningEnvelope(ReasoningFamily.AnthropicMessages, thinking.AsReadOnly(), ordered.AsReadOnly())
                } else { nil })
            let (normalized, reported) = NormalizeUsage(wire)
            let completion = CanonicalCompletion(StringValue(message, "id") ?? "", StringValue(message, "model") ?? "",
                Count(message, "created") ?? 0L, []CompletionChoice{CompletionChoice(0, assistant, finish)},
                normalized, reported)
            let needsRefusalText = visible == "" && calls.Count == 0 && !string.IsNullOrEmpty(refusal)
            let chunks = SplitReasoningChunks(blocks, ordered, calls, refusal, finish, needsRefusalText)
            return AnthropicStreamResult(wire, completion, checks.AsReadOnly(), runnable.AsReadOnly(),
                failures.AsReadOnly(), metadata.AsReadOnly(), chunks)
        }

        internal func StartsReasoningChunk(previous string, next string) bool ->
            next is ("thinking" or "redacted_thinking") && previous is not ("thinking" or "redacted_thinking")

        private func TextBlock(text string) JsonElement -> Render(writer -> {
            writer.WriteStartObject()
            writer.WriteString("type", "text")
            writer.WriteString("text", text)
            writer.WriteEndObject()
        })

        private func SplitReasoningChunks(blocks IReadOnlyList[AnthropicStreamBlock], ordered List[JsonElement],
                                          calls List[ToolCall], refusal string?, finish string,
                                          needsRefusalText bool) IReadOnlyList[CompletionChoice]? {
            if blocks.Count < 2 { return nil }
            let boundaries = List[int32]{0}
            for i in 1 ... blocks.Count {
                if StartsReasoningChunk(blocks[i - 1].Kind, blocks[i].Kind) { boundaries.Add(i) }
            }
            if boundaries.Count == 1 { return nil }
            boundaries.Add(blocks.Count)
            let choices = List[CompletionChoice](boundaries.Count - 1)
            var callIndex = 0
            for i in 0 ... (boundaries.Count - 1) {
                let text = StringBuilder()
                let reasoning = StringBuilder()
                let thinking = List[JsonElement]()
                let tools = List[ToolCall]()
                let start = boundaries[i]
                let end = boundaries[i + 1]
                let last = i == boundaries.Count - 2
                for j in start ... end {
                    let block = blocks[j]
                    if block.Checked != nil {
                        tools.Add(calls[callIndex])
                        callIndex++
                    }
                    if block.Kind == "text" { let _ = text.Append(block.Text) }
                    if block.Kind is ("thinking" or "redacted_thinking") {
                        thinking.Add(ordered[j])
                        if block.Kind == "thinking" && !block.Interruption { let _ = reasoning.Append(block.Text) }
                    }
                }
                let orderedEnd = if last { ordered.Count } else { end }
                for j in end ... orderedEnd {
                    let _ = text.Append(StringValue(ordered[j], "text"))
                }
                let replay = ordered.GetRange(start, orderedEnd - start)
                if last && needsRefusalText {
                    let fallback = CompletionPostProcessing.FilteredText(refusal)
                    let _ = text.Append(fallback)
                    replay.Add(TextBlock(fallback))
                }
                let choice = CanonicalMessage(MessageRole.Assistant,
                    if text.Length == 0 { nil } else { TextContent(text.ToString()) },
                    ToolCalls: if tools.Count == 0 { nil } else { tools.AsReadOnly() },
                    ReasoningText: if reasoning.Length == 0 { nil } else { reasoning.ToString() },
                    Refusal: if last { refusal } else { nil },
                    ReasoningBlocks: ReasoningEnvelope(ReasoningFamily.AnthropicMessages, thinking.AsReadOnly(),
                        replay.AsReadOnly()))
                choices.Add(CompletionChoice(i, choice, if last { finish } else { nil }))
            }
            return choices.AsReadOnly()
        }

        internal func AssistantEvents(original AnthropicStreamResult, resolved AnthropicStreamResult,
                                      turnId string, interactionId string?, apiCallId string,
                                      streaming AttemptStreaming? = nil) IReadOnlyList[EventEmission] {
            if let chunks = resolved.Chunks {
                return ChunkEvents(original, chunks, resolved.Completion.Choices[0].FinishReason, turnId,
                    interactionId, apiCallId, streaming)
            }
            let choices = original.Completion.Choices
            let finish = resolved.Completion.Choices[0].FinishReason
            if choices.Count > 1 && finish != "content_filter" {
                for choice in choices {
                    let message = choice.Message
                    if message.ReasoningBlocks != nil || message.ReasoningOpaque != nil || message.EncryptedContent != nil {
                        return ChunkEvents(original, choices, finish, turnId, interactionId, apiCallId, streaming)
                    }
                }
            }
            return []EventEmission{AssistantEvent(resolved, streaming?.MessageId(0) ?? Guid.NewGuid().ToString("N"),
                turnId: turnId, interactionId: interactionId, apiCallId: apiCallId)}
        }

        private func ChunkEvents(result AnthropicStreamResult, choices IReadOnlyList[CompletionChoice], finish string?,
                                turnId string, interactionId string?, apiCallId string,
                                streaming AttemptStreaming?) IReadOnlyList[EventEmission] {
            let events = List[EventEmission](choices.Count)
            var callStart = 0
            for i in 0 ... choices.Count {
                let choice = choices[i]
                let callEnd = callStart + (choice.Message.ToolCalls?.Count ?? 0)
                events.Add(RenderAssistantEvent(result, choice with { FinishReason = if i == choices.Count - 1 { finish } else { nil } },
                    callStart, callEnd, streaming?.MessageId(i) ?? Guid.NewGuid().ToString("N"), i, choices.Count,
                    turnId, interactionId, apiCallId))
                callStart = callEnd
            }
            return events.AsReadOnly()
        }

        internal func AssistantEvent(result AnthropicStreamResult, messageId string, chunkIndex int64? = nil,
                                     chunkCount int64? = nil, turnId string? = nil, interactionId string? = nil,
                                     apiCallId string? = nil) EventEmission ->
            RenderAssistantEvent(result, result.Completion.Choices[0], 0, result.ToolChecks.Count, messageId,
                chunkIndex, chunkCount, turnId, interactionId, apiCallId)

        private func RenderAssistantEvent(result AnthropicStreamResult, choice CompletionChoice,
                                          callStart int32, callEnd int32, messageId string, chunkIndex int64?,
                                          chunkCount int64?, turnId string?, interactionId string?, apiCallId string?) EventEmission {
            let message = choice.Message
            let data = Render(writer -> {
                writer.WriteStartObject()
                writer.WriteString("messageId", messageId)
                writer.WriteString("content", CompletionPostProcessing.VisibleText(message.Content))
                writer.WriteString("model", result.Completion.Model)
                if let finish = choice.FinishReason { writer.WriteString("finishReason", finish) }
                if let turn = turnId { writer.WriteString("turnId", turn) }
                if let interaction = interactionId { writer.WriteString("interactionId", interaction) }
                if let call = apiCallId { writer.WriteString("apiCallId", call) }
                if let index = chunkIndex { writer.WriteNumber("chunkIndex", index) }
                if let count = chunkCount { writer.WriteNumber("chunkCount", count) }
                if chunkIndex == nil || chunkIndex == chunkCount - 1L {
                    if let tokens = result.Completion.ProviderReportedUsage.OutputTokens {
                        writer.WriteNumber("outputTokens", tokens)
                    }
                }
                if let refusal = message.Refusal { writer.WriteString("refusal", refusal) }
                if let reasoning = message.ReasoningText { writer.WriteString("reasoningText", reasoning) }
                if let opaque = message.ReasoningOpaque { writer.WriteString("reasoningOpaque", opaque) }
                if let encrypted = message.EncryptedContent { writer.WriteString("encryptedContent", encrypted) }
                if let envelope = message.ReasoningBlocks {
                    writer.WriteStartObject("reasoningBlocks")
                    writer.WriteString("provider", envelope.Provider)
                    writer.WriteStartArray("blocks")
                    for block in envelope.Blocks { Raw(writer, block) }
                    writer.WriteEndArray()
                    if let ordered = envelope.OrderedBlocks {
                        writer.WriteStartArray("orderedBlocks")
                        for block in ordered { Raw(writer, block) }
                        writer.WriteEndArray()
                    }
                    writer.WriteEndObject()
                }
                let checks = result.ToolChecks
                let metadata = result.ToolMetadata
                if callStart != callEnd {
                    writer.WriteStartArray("toolRequests")
                    var hasMetadata = false
                    for i in callStart ... callEnd {
                        let check = checks[i]
                        let call = check.Call
                        let details = metadata[i]
                        writer.WriteStartObject()
                        writer.WriteString("toolCallId", call.Id)
                        writer.WriteString("type", "function")
                        writer.WriteString("name", details.Name)
                        ToolRecords.WriteCaller(writer, call.Caller, "caller")
                        writer.WritePropertyName("arguments")
                        if check.Failure != nil && !details.ArgumentsTruncated && details.Name != "" {
                            // Keep an invalid JSON shape for a failed function call, not the cleared input.
                            writer.WriteNullValue()
                        } else {
                            writer.WriteRawValue((call.Input as FunctionInput)!!.Arguments, skipInputValidation: true)
                        }
                        writer.WriteEndObject()
                        hasMetadata = hasMetadata || details.RawArguments != nil || details.ArgumentsTruncated || call.ExecutionSuppressed
                    }
                    writer.WriteEndArray()
                    if hasMetadata {
                        writer.WriteStartArray("toolRequestMetadata")
                        for i in callStart ... callEnd {
                            let item = metadata[i]
                            let check = checks[i]
                            writer.WriteStartObject()
                            if item.ArgumentsTruncated { writer.WriteBoolean("argumentsTruncated", true) }
                            if let raw = item.RawArguments { writer.WriteString("rawArguments", raw) }
                            if let error = check.ArgumentError { writer.WriteString("argumentError", error) }
                            if check.Call.ExecutionSuppressed { writer.WriteBoolean("executionSuppressed", true) }
                            writer.WriteEndObject()
                        }
                        writer.WriteEndArray()
                    }
                }
                writer.WriteEndObject()
            }, ResponseNesting + 1)
            return EventEmission("assistant.message", data)
        }

        internal func FinishReason(reason string?) string ->
            switch reason {
                case "max_tokens" or "model_context_window_exceeded": "length"
                case "tool_use": "tool_calls"
                case "refusal": "content_filter"
                default: "stop"
            }

        internal func KeepSafeReplay(original JsonElement, redacted JsonElement) JsonElement {
            let envelope = ProjectionField.Member(original, "reasoningBlocks")
            if ProjectionField.Text(envelope, "provider") != ReasoningFamily.AnthropicMessages { return redacted }
            let originalBlocks = ProjectionField.Member(envelope, "orderedBlocks")
            if originalBlocks.ValueKind != JsonValueKind.Array { return redacted }
            let safe = ProjectionField.Member(ProjectionField.Member(redacted, "reasoningBlocks"), "orderedBlocks")
            if safe.ValueKind != JsonValueKind.Array { return ContractWire.RemoveEventProperty(redacted, "reasoningBlocks") }
            var safeBlocks = safe.EnumerateArray()
            for block in originalBlocks.EnumerateArray() {
                let hasSafeBlock = safeBlocks.MoveNext()
                if ProjectionField.Text(block, "type") is not ("thinking" or "redacted_thinking") { continue }
                // Do not retain the native envelope if a signed or opaque block was changed by redaction.
                if !hasSafeBlock || !SameThinking(block, safeBlocks.Current) {
                    return ContractWire.RemoveEventProperty(redacted, "reasoningBlocks")
                }
            }
            return redacted
        }

        private func SameThinking(original JsonElement, redacted JsonElement) bool {
            try { return JsonElement.DeepEquals(original, redacted) }
            catch (InvalidOperationException) { return false }
        }

        internal func TryWriteReplayContent(writer Utf8JsonWriter, assistant CanonicalMessage) bool {
            let envelope = ReasoningReplay.NativeEnvelope(assistant, ReasoningFamily.AnthropicMessages, nil)
            if assistant.Role != MessageRole.Assistant || envelope?.OrderedBlocks is not IReadOnlyList[JsonElement] blocks {
                return false
            }
            writer.WriteStartArray("content")
            for block in blocks { Raw(writer, block) }
            writer.WriteEndArray()
            return true
        }

        internal func NormalizeUsage(message JsonElement) (JsonElement?, ProviderReportedUsage) {
            if Property(message, "usage") is not JsonElement usage { return (nil, ProviderReportedUsage()) }
            let reported = ReadReportedUsage(key -> Property(usage, key), true)
            let input = reported.InputTokens
            let output = reported.OutputTokens
            let read = reported.CacheReadTokens
            let write = reported.CacheWriteTokens
            let ttl = CacheCreationTtl(usage, write)
            let reasoning = reported.ReasoningTokens
            let normalized = Render(writer -> {
                writer.WriteStartObject()
                if let count = input {
                    let cacheRead = read ?? 0L
                    let cacheWrite = write ?? 0L
                    if int64.MaxValue - count - cacheRead < cacheWrite { throw JsonException("Anthropic prompt token count is out of range.") }
                    writer.WriteNumber("prompt_tokens", count + cacheRead + cacheWrite)
                }
                if let count = output { writer.WriteNumber("completion_tokens", count) }
                if read != nil || write != nil || ttl != nil {
                    writer.WriteStartObject("prompt_tokens_details")
                    if let count = read { writer.WriteNumber("cached_tokens", count) }
                    if let count = write { writer.WriteNumber("cache_creation_tokens", count) }
                    if let lifetime = ttl { writer.WriteString("cache_creation_ttl", lifetime) }
                    writer.WriteEndObject()
                }
                if let count = reasoning {
                    writer.WriteStartObject("completion_tokens_details")
                    writer.WriteNumber("reasoning_tokens", count)
                    writer.WriteEndObject()
                }
                if Property(usage, "cost") is JsonElement cost && cost.ValueKind == JsonValueKind.Number {
                    WriteProperty(writer, "cost", cost)
                }
                writer.WriteEndObject()
            })
            return (normalized, reported)
        }

        internal func ReadReportedUsage(read Func[string, JsonElement?], strict bool) ProviderReportedUsage {
            let details = read("output_tokens_details")
            return ProviderReportedUsage(
                ReportedCount(read("input_tokens"), strict), ReportedCount(read("output_tokens"), strict),
                ReportedCount(read("cache_read_input_tokens"), strict), ReportedCount(read("cache_creation_input_tokens"), strict),
                ReportedCount(if let value = details { Property(value, "thinking_tokens") } else { nil }, strict))
        }

        private func CacheCreationTtl(usage JsonElement, write int64?) string? {
            if let breakdown = Property(usage, "cache_creation") {
                let shortWrite = (Count(breakdown, "ephemeral_5m_input_tokens") ?? 0L) > 0L
                let longWrite = (Count(breakdown, "ephemeral_1h_input_tokens") ?? 0L) > 0L
                if shortWrite && longWrite { return "mixed" }
                if shortWrite { return "5m" }
                if longWrite { return "1h" }
                return nil
            }
            return if (write ?? 0L) > 0L { "5m" } else { nil }
        }

        private func WriteBlock(block AnthropicStreamBlock, call CheckedToolCall?, name string? = nil) JsonElement {
            let arguments = (call?.Call.Input as FunctionInput)?.Arguments ?? block.ServerInput
            if !block.Changed && arguments == nil { return block.Raw }
            let output = StringBuilder("{")
            let textKey = if block.Kind == "thinking" { "thinking" } else { "text" }
            let text = if !block.Changed { nil }
                else if block.Kind == "thinking" { "\"" + block.RawThinking.ToString() + "\"" }
                else { "\"" + JsonEncodedText.Encode(block.Text.ToString()).ToString() + "\"" }
            let signature = if let escaped = block.Signature { "\"" + escaped.ToString() + "\"" } else { nil }
            let encodedName = if name == nil { nil } else { "\"name\":\"" + JsonEncodedText.Encode(name).ToString() + "\"" }
            var textWritten = false
            var inputWritten = false
            var nameWritten = false
            var signatureWritten = false
            var citations JsonElement? = nil
            for property in block.Raw.EnumerateObject() {
                if text != nil && IsBlockMember(property, textKey) {
                    AppendBlockItem(output, "\"" + textKey + "\":" + text)
                    textWritten = true
                } else if arguments != nil && IsBlockMember(property, "input") {
                    AppendBlockItem(output, "\"input\":" + arguments)
                    inputWritten = true
                } else if encodedName != nil && IsBlockMember(property, "name") {
                    AppendBlockItem(output, encodedName)
                    nameWritten = true
                } else if signature != nil && IsBlockMember(property, "signature") {
                    AppendBlockItem(output, "\"signature\":" + signature)
                    signatureWritten = true
                } else if block.Citations.Count != 0 && IsBlockMember(property, "citations") {
                    citations = property.Value
                } else {
                    // Copy the source property token, including opaque names and escaped values.
                    AppendBlockItem(output, property.ToString())
                }
            }
            if text != nil && !textWritten && (block.Text.Length != 0 || block.Kind == "thinking") {
                AppendBlockItem(output, "\"" + textKey + "\":" + text)
            }
            if arguments != nil && !inputWritten { AppendBlockItem(output, "\"input\":" + arguments) }
            if encodedName != nil && !nameWritten { AppendBlockItem(output, encodedName) }
            if signature != nil && !signatureWritten { AppendBlockItem(output, "\"signature\":" + signature) }
            if block.Citations.Count != 0 {
                let items = StringBuilder("[")
                if let original = citations {
                    if original.ValueKind != JsonValueKind.Null {
                        for item in original.EnumerateArray() { AppendBlockItem(items, item.GetRawText()) }
                    }
                }
                for item in block.Citations { AppendBlockItem(items, item.GetRawText()) }
                let _ = items.Append(']')
                AppendBlockItem(output, "\"citations\":" + items.ToString())
            }
            let _ = output.Append('}')
            return JsonElement.Parse(output.ToString(), JsonDocumentOptions{MaxDepth: ResponseNesting})
        }

        private func IsBlockMember(property JsonProperty, name string) bool {
            try { return property.NameEquals(name) }
            catch (InvalidOperationException) { return false } // An opaque lone surrogate cannot match a known name.
        }

        private func AppendBlockItem(output StringBuilder, raw string) {
            if output.Length > 1 { let _ = output.Append(',') }
            let _ = output.Append(raw)
        }

        internal func FindProperty(value JsonElement, key string) JsonElement? {
            if value.ValueKind != JsonValueKind.Object { return nil }
            try { return if value.TryGetProperty(key, out let field) { field } else { nil } }
            catch (InvalidOperationException) {
                var match JsonElement? = nil
                for property in value.EnumerateObject() {
                    if IsBlockMember(property, key) { match = property.Value }
                }
                return match
            }
        }

        internal func Property(value JsonElement, key string) JsonElement? ->
            if let field = FindProperty(value, key) {
                if field.ValueKind != JsonValueKind.Null { field } else { nil }
            } else { nil }

        internal func StringValue(value JsonElement, key string) string? ->
            if let field = Property(value, key) {
                if field.ValueKind == JsonValueKind.String { field.GetString() } else { nil }
            } else { nil }

        private func Count(value JsonElement, key string) int64? -> ReportedCount(Property(value, key), true)

        private func ReportedCount(field JsonElement?, strict bool) int64? {
            if let count = field {
                if count.ValueKind == JsonValueKind.Number && count.TryGetInt64(out let result) && result >= 0L { return result }
                if strict { throw JsonException("Invalid Anthropic token count.") }
            }
            return nil
        }

        private func WriteProperty(writer Utf8JsonWriter, key string, value JsonElement?) {
            if let field = value {
                writer.WritePropertyName(key)
                Raw(writer, field)
            }
        }

        internal func Raw(writer Utf8JsonWriter, value JsonElement) ->
            writer.WriteRawValue(value.GetRawText(), skipInputValidation: true)

        private func Render(write Action[Utf8JsonWriter], depth int32 = ResponseNesting) JsonElement {
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            write(writer)
            writer.Flush()
            return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: depth})
        }
    }
}
