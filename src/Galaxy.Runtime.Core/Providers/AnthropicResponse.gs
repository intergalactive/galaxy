package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import System
import System.Buffers
import System.Collections.Generic
import System.Text
import System.Text.Json

internal data class AnthropicStreamResult(WireResponse JsonElement, Completion CanonicalCompletion,
                                         ToolChecks IReadOnlyList[CheckedToolCall], RunnableTools IReadOnlyList[ToolCall],
                                         ToolFailures IReadOnlyList[CanonicalMessage])

internal sealed class MissingToolCallIdException : JsonException(InterfaceStrings.Format(StringKeys.S05_034)) {}

internal class AnthropicResponse {
    shared {
        private const SalvagedIds string = "galaxy_salvaged_tool_input_ids"
        private const InvalidToolName string = "invalid_tool_call"
        // The response object, content array, and content block wrap the tool input.
        private const ResponseNesting int32 = Limits.MaxJsonNestingDepth + 3

        internal func Normalize(message JsonElement, blocks IReadOnlyList[AnthropicStreamBlock],
                                usage IReadOnlyDictionary[string, JsonElement], stopReason JsonElement?,
                                stopSequence JsonElement?, stopDetails JsonElement?, inputTransformations JsonElement?) AnthropicStreamResult {
            var terminal AnthropicStreamBlock? = nil
            for block in blocks {
                if block.Kind == "tool_use" && string.IsNullOrEmpty(block.ToolId) { throw MissingToolCallIdException() }
                if !block.Interruption { terminal = block }
            }
            let reason = if let value = stopReason { value.GetString() } else { nil }
            let finish = FinishReason(reason)
            let atLimit = finish == "length"
            let interrupted = blocks.Count != 0 && blocks[blocks.Count - 1].Interruption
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
            var native = false
            for block in blocks {
                var call CheckedToolCall? = nil
                var serverInput string? = nil
                var repairName = false
                if let id = block.ToolId {
                    let raw = if block.HasInputDelta { block.Input.ToString() } else { block.InitialInput?.GetRawText() ?? "" }
                    let name = block.ToolName
                    repairName = string.IsNullOrEmpty(name)
                    let tool = if repairName {
                        ToolCall(id, FunctionInput(InvalidToolName, "{}"), PrecomputedFailure:
                            InterfaceStrings.Format(StringKeys.S18_020, []StringSlot{StringSlot("raw arguments", raw)}))
                    } else { ToolCall(id, FunctionInput(name!!, raw)) }
                    call = ToolArguments.Check(tool, ClientKind.Anthropic)
                } else if block.Kind == "server_tool_use" && block.HasInputDelta {
                    let checked = ToolArguments.Check(ToolCall("", FunctionInput("", block.Input.ToString())), ClientKind.Anthropic)
                    if checked.Failure == nil && checked.Call.Input is FunctionInput function { serverInput = function.Arguments }
                }
                let wireBlock = WriteBlock(block, (call?.Call.Input as FunctionInput)?.Arguments ?? serverInput)
                wireBlocks.Add(wireBlock)
                var canonicalBlock = wireBlock
                if call != nil {
                    let terminalIncomplete = block == terminal &&
                        (block.Unclosed || block.MissingInput || call.Status == ToolArgumentStatus.Repaired)
                    let incomplete = terminalIncomplete || (block.Unclosed && atLimit)
                    if incomplete { salvagedIds.Add(call.Call.Id) }
                    if atLimit && incomplete && !repairName {
                        call = ToolArguments.Check(call.Call, ClientKind.Anthropic, true)
                    }
                    if (atLimit && incomplete) || repairName {
                        canonicalBlock = WriteBlock(block, (call.Call.Input as FunctionInput)?.Arguments, repairName)
                    }
                    checks.Add(call)
                    calls.Add(call.Call)
                    if let failure = call.Failure { failures.Add(failure) }
                    else if !interrupted || !terminalIncomplete { runnable.Add(call.Call) }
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
                        "input_transformations" or SalvagedIds) {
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
            let assistant = CanonicalMessage(MessageRole.Assistant,
                if text.Length == 0 { nil } else { TextContent(text.ToString()) },
                ToolCalls: if calls.Count == 0 { nil } else { calls.AsReadOnly() },
                ReasoningText: if reasoning.Length == 0 { nil } else { reasoning.ToString() },
                ReasoningBlocks: if native {
                    ReasoningEnvelope(ReasoningFamily.AnthropicMessages, thinking.AsReadOnly(), ordered.AsReadOnly())
                } else { nil })
            let (normalized, reported) = NormalizeUsage(wire)
            let completion = CanonicalCompletion(StringValue(message, "id") ?? "", StringValue(message, "model") ?? "",
                Count(message, "created") ?? 0L, []CompletionChoice{CompletionChoice(0, assistant, finish)},
                normalized, reported)
            return AnthropicStreamResult(wire, completion, checks.AsReadOnly(), runnable.AsReadOnly(), failures.AsReadOnly())
        }

        internal func FinishReason(reason string?) string ->
            switch reason {
                case "max_tokens" or "model_context_window_exceeded": "length"
                case "tool_use": "tool_calls"
                case "refusal": "content_filter"
                default: "stop"
            }

        internal func TryWriteReplayContent(writer Utf8JsonWriter, assistant CanonicalMessage) bool {
            let envelope = ReasoningReplay.NativeEnvelope(assistant, ReasoningFamily.AnthropicMessages, nil, nil)
            if assistant.Role != MessageRole.Assistant || envelope?.OrderedBlocks is not IReadOnlyList[JsonElement] blocks {
                return false
            }
            writer.WriteStartArray("content")
            for block in blocks { Raw(writer, block) }
            writer.WriteEndArray()
            return true
        }

        internal func RemapReplayToolIds(envelope ReasoningEnvelope, original IReadOnlyList[ToolCall],
                                        mapped IReadOnlyList[ToolCall]) ReasoningEnvelope {
            let ids = Dictionary[string, Queue[string]](StringComparer.Ordinal)
            for var i = 0; i < original.Count; i++ {
                let id = original[i].Id
                if !ids.TryGetValue(id, out var queue) {
                    queue = Queue[string]()
                    ids.Add(id, queue)
                }
                queue.Enqueue(mapped[i].Id)
            }
            let blocks = envelope.OrderedBlocks!!
            let ordered = List[JsonElement](blocks.Count)
            var changed = false
            for block in blocks {
                if StringValue(block, "type") == "tool_use" && StringValue(block, "id") is string id &&
                   ids.TryGetValue(id, out let queue) && queue.TryDequeue(out let mappedId) && id != mappedId {
                    let encoded = "\"" + JsonEncodedText.Encode(mappedId).ToString() + "\""
                    ordered.Add(ReplaceReplayMember(block, "id", Encoding.UTF8.GetBytes(encoded)))
                    changed = true
                } else { ordered.Add(block) }
            }
            if !changed { return envelope }
            let raw = if let persisted = envelope.Raw {
                let source = Encoding.UTF8.GetBytes(persisted.GetProperty("orderedBlocks").GetRawText())
                var reader = Utf8JsonReader(source, JsonReaderOptions{MaxDepth: Limits.MaxJsonNestingDepth})
                let array = ArrayBufferWriter[uint8]()
                let _ = reader.Read()
                var cursor = 0
                for block in ordered {
                    let _ = reader.Read()
                    let start = int32(reader.TokenStartIndex)
                    array.Write(source.AsSpan(cursor, start - cursor))
                    array.Write(Encoding.UTF8.GetBytes(block.GetRawText()))
                    reader.Skip()
                    cursor = int32(reader.BytesConsumed)
                }
                array.Write(source.AsSpan(cursor))
                ReplaceReplayMember(persisted, "orderedBlocks", array.WrittenSpan)
            } else { nil }
            return envelope with { OrderedBlocks = ordered.AsReadOnly(), Raw = raw }
        }

        private func ReplaceReplayMember(value JsonElement, name string, replacement ReadOnlySpan[uint8]) JsonElement {
            // Replace the same last occurrence JsonElement reads without decoding opaque keys or values.
            let source = Encoding.UTF8.GetBytes(value.GetRawText())
            var reader = Utf8JsonReader(source, JsonReaderOptions{MaxDepth: Limits.MaxJsonNestingDepth})
            let _ = reader.Read()
            var start = 0
            var end = 0
            while reader.Read() && reader.TokenType == JsonTokenType.PropertyName {
                // Escaped lone surrogates in opaque names cannot match a known member.
                var matches = false
                try { matches = reader.ValueTextEquals(name) } catch (InvalidOperationException) {}
                let _ = reader.Read()
                if matches { start = int32(reader.TokenStartIndex) }
                reader.Skip()
                if matches { end = int32(reader.BytesConsumed) }
            }
            let buffer = ArrayBufferWriter[uint8]()
            buffer.Write(source.AsSpan(0, start))
            buffer.Write(replacement)
            buffer.Write(source.AsSpan(end))
            return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        }

        internal func NormalizeUsage(message JsonElement) (JsonElement?, ProviderReportedUsage) {
            if Property(message, "usage") is not JsonElement usage { return (nil, ProviderReportedUsage()) }
            let input = Count(usage, "input_tokens")
            let output = Count(usage, "output_tokens")
            let read = Count(usage, "cache_read_input_tokens")
            let write = Count(usage, "cache_creation_input_tokens")
            let ttl = CacheCreationTtl(usage, write)
            let reasoning = if let details = Property(usage, "output_tokens_details") {
                Count(details, "thinking_tokens")
            } else { nil }
            let reported = ProviderReportedUsage(input, output, read, write, reasoning)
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
                writer.WriteEndObject()
            })
            return (normalized, reported)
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

        private func WriteBlock(block AnthropicStreamBlock, arguments string?, repairName bool = false) JsonElement {
            if !block.Changed && arguments == nil { return block.Raw }
            let output = StringBuilder("{")
            let textKey = if block.Kind == "thinking" { "thinking" } else { "text" }
            let text = if !block.Changed { nil }
                else if block.Kind == "thinking" { "\"" + block.RawThinking.ToString() + "\"" }
                else { "\"" + JsonEncodedText.Encode(block.Text.ToString()).ToString() + "\"" }
            let signature = if let escaped = block.Signature { "\"" + escaped.ToString() + "\"" } else { nil }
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
                } else if repairName && IsBlockMember(property, "name") {
                    AppendBlockItem(output, "\"name\":\"" + InvalidToolName + "\"")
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
            if repairName && !nameWritten { AppendBlockItem(output, "\"name\":\"" + InvalidToolName + "\"") }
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

        private func Count(value JsonElement, key string) int64? {
            if let count = Property(value, key) {
                if count.ValueKind == JsonValueKind.Number && count.TryGetInt64(out let result) && result >= 0L { return result }
                throw JsonException("Invalid Anthropic token count.")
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

        private func Render(write Action[Utf8JsonWriter]) JsonElement {
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            write(writer)
            writer.Flush()
            return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: ResponseNesting})
        }
    }
}
