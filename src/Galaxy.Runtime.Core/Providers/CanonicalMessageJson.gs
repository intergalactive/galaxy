package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Text.Json

internal class CanonicalMessageJson {
    shared {
        internal func Read(value JsonElement) CanonicalMessage {
            let role = ReadRequiredString(value, "role")
            if !MessageRole.IsKnown(role) { throw JsonException("Unknown canonical message role.") }
            if role == MessageRole.SdkToolUpdate {
                return CanonicalMessage(role, ToolSetUpdate: ReadToolSetUpdate(value))
            }
            let content = ReadContent(value, role)
            let toolCallId = ReadString(value, "tool_call_id")
            if (role == MessageRole.System || role == MessageRole.User || role == MessageRole.Tool) &&
               (content == nil || content is NullContent) {
                throw JsonException("Canonical message content is required for this role.")
            }
            if role == MessageRole.Tool && toolCallId == nil {
                throw JsonException("Canonical tool message requires tool_call_id.")
            }
            let reasoning = if let envelope = ReadObject(value, "reasoningBlocks") {
                ReasoningEnvelope(ReadRequiredString(envelope, "provider"),
                    ReadArray(envelope, "blocks") ?? Array.Empty[JsonElement](),
                    ReadArray(envelope, "orderedBlocks"), envelope.Clone())
            } else { nil }
            let serverTools = if let envelope = ReadObject(value, "serverTools") {
                let provider = ReadRequiredString(envelope, "provider")
                if provider != ReasoningFamily.OpenAiResponses && provider != ReasoningFamily.AnthropicMessages {
                    throw JsonException("Unknown hosted tool provider.")
                }
                ServerToolsEnvelope(provider, ReadRequiredString(envelope, "model"),
                    ReadArray(envelope, "items"), ReadArray(envelope, "rawContentBlocks"))
            } else { nil }
            let baseline = if let details = ReadObject(value, "responsesReasoning") {
                ResponsesReasoningBaseline(ReadRequiredString(details, "model"), ReadRequiredString(details, "initialEffort"),
                    ReadRequiredString(details, "effort"))
            } else { nil }
            let source = if let attribution = ReadObject(value, "__galaxyMessageSource") {
                MessageSource(ReadRequiredString(attribution, "kind"), ReadString(attribution, "name"), ReadString(attribution, "pluginName"))
            } else { nil }
            let tokens = if value.TryGetProperty("outputTokens", out let count) && count.ValueKind == JsonValueKind.Number &&
                count.TryGetInt32(out let parsed) { parsed } else { nil }
            return CanonicalMessage(role, content, ReadString(value, "name"), ReadToolCalls(value),
                toolCallId, ReadString(value, "reasoning_text") ?? (if role == MessageRole.Assistant {
                    ProjectionField.Text(value, "reasoning_content") ?? ProjectionField.Text(value, "reasoning")
                } else { nil }), ReadString(value, "reasoning_opaque"),
                reasoning, serverTools, ReadString(value, "apiCallId"), ReadString(value, "providerId"),
                ReadString(value, "phase"), ReadString(value, "responses_message_status"), ReadString(value, "refusal"),
                EncryptedContent: ReadString(value, "encrypted_content"), ReasoningWireField: ReadString(value, "reasoningWireField"),
                Citations: ProjectionField.Get(value, "citations"), OutputTokens: tokens,
                GalaxyInterruptedSeparator: ReadString(value, "galaxyInterruptedSeparator"), ResponsesReasoning: baseline, Source: source,
                Caller: ToolRecords.ReadCaller(value),
                GalaxyCompactionInstruction: ProjectionField.Flag(value, "galaxyCompactionInstruction") == true)
        }

        internal func Write(writer Utf8JsonWriter, message CanonicalMessage, modelVisible bool = false,
                            imageMetadata bool = false) {
            writer.WriteStartObject()
            writer.WriteString("role", message.Role)
            if message.Role == MessageRole.SdkToolUpdate {
                let update = message.ToolSetUpdate ?? throw JsonException("Canonical tool-set update requires additions and removals.")
                writer.WriteStartArray("additions")
                for definition in update.Additions { ToolRecords.WriteDefinition(writer, definition, modelVisible) }
                writer.WriteEndArray()
                writer.WriteStartArray("removals")
                for name in update.Removals { writer.WriteStringValue(name) }
                writer.WriteEndArray()
                writer.WriteEndObject()
                return
            }
            if let content = message.Content {
                writer.WritePropertyName("content")
                WriteContent(writer, content, modelVisible, imageMetadata)
            }
            WriteString(writer, "name", message.Name)
            if let calls = message.ToolCalls {
                writer.WriteStartArray("tool_calls")
                for call in calls { ToolRecords.WriteCall(writer, call) }
                writer.WriteEndArray()
            }
            WriteString(writer, "tool_call_id", message.ToolCallId)
            ToolRecords.WriteCaller(writer, message.Caller)
            WriteString(writer, "reasoning_text", message.ReasoningText)
            WriteString(writer, "reasoning_opaque", message.ReasoningOpaque)
            if let envelope = message.ReasoningBlocks {
                if let raw = envelope.Raw {
                    writer.WritePropertyName("reasoningBlocks")
                    ModelVisibleJson.Write(writer, raw, modelVisible, nativeToolInputs: true)
                } else {
                    writer.WriteStartObject("reasoningBlocks")
                    writer.WriteString("provider", envelope.Provider)
                    WriteString(writer, "providerType", envelope.SourceProviderType)
                    WriteArray(writer, "blocks", envelope.Blocks, modelVisible)
                    WriteArray(writer, "orderedBlocks", envelope.OrderedBlocks, modelVisible)
                    writer.WriteEndObject()
                }
            }
            if let tools = message.ServerTools {
                writer.WriteStartObject("serverTools")
                writer.WriteString("provider", tools.Provider)
                writer.WriteString("model", tools.Model)
                WriteArray(writer, "items", tools.Items, modelVisible)
                WriteArray(writer, "rawContentBlocks", tools.RawContentBlocks, modelVisible)
                writer.WriteEndObject()
            }
            WriteString(writer, "apiCallId", message.ApiCallId)
            WriteString(writer, "providerId", message.ProviderId)
            if message.Phase != "" { WriteString(writer, "phase", message.Phase) }
            WriteString(writer, "responses_message_status", message.ResponsesMessageStatus)
            WriteString(writer, "refusal", message.Refusal)
            WriteString(writer, "encrypted_content", message.EncryptedContent)
            WriteString(writer, "reasoningWireField", message.ReasoningWireField)
            WriteString(writer, "galaxyInterruptedSeparator", message.GalaxyInterruptedSeparator)
            if message.GalaxyCompactionInstruction { writer.WriteBoolean("galaxyCompactionInstruction", true) }
            if let citations = message.Citations {
                writer.WritePropertyName("citations")
                ModelVisibleJson.Write(writer, citations, modelVisible)
            }
            if let tokens = message.OutputTokens { writer.WriteNumber("outputTokens", tokens) }
            if let baseline = message.ResponsesReasoning {
                writer.WriteStartObject("responsesReasoning")
                writer.WriteString("model", baseline.Model)
                writer.WriteString("initialEffort", baseline.InitialEffort)
                writer.WriteString("effort", baseline.Effort)
                writer.WriteEndObject()
            }
            if !modelVisible {
                if let attribution = message.Source {
                    writer.WriteStartObject("__galaxyMessageSource")
                    writer.WriteString("kind", attribution.Kind)
                    WriteString(writer, "name", attribution.Name)
                    WriteString(writer, "pluginName", attribution.PluginName)
                    writer.WriteEndObject()
                }
            }
            writer.WriteEndObject()
        }

        private func ReadToolCalls(value JsonElement) IReadOnlyList[ToolCall]? {
            if !value.TryGetProperty("tool_calls", out let calls) || calls.ValueKind == JsonValueKind.Null { return nil }
            if calls.ValueKind != JsonValueKind.Array { throw JsonException("Expected an array for 'tool_calls'.") }
            let items = List[ToolCall](calls.GetArrayLength())
            for call in calls.EnumerateArray() { items.Add(ToolRecords.ReadCall(call)) }
            return items.AsReadOnly()
        }

        private func ReadToolSetUpdate(value JsonElement) SdkToolSetUpdate {
            let additions = List[ToolDefinition]()
            if !value.TryGetProperty("additions", out let definitions) || definitions.ValueKind != JsonValueKind.Array {
                throw JsonException("Canonical tool-set update requires additions.")
            }
            for definition in definitions.EnumerateArray() { additions.Add(ToolRecords.ReadDefinition(definition)) }
            if !value.TryGetProperty("removals", out let names) || names.ValueKind != JsonValueKind.Array {
                throw JsonException("Canonical tool-set update requires a removals array.")
            }
            let removals = List[string](names.GetArrayLength())
            for name in names.EnumerateArray() {
                if name.ValueKind != JsonValueKind.String {
                    throw JsonException("A tool-set removal must be a tool name.")
                }
                removals.Add(name.GetString()!!)
            }
            return SdkToolSetUpdate(additions.AsReadOnly(), removals.AsReadOnly())
        }

        private func ReadContent(value JsonElement, role string) MessageContent? {
            if !value.TryGetProperty("content", out let content) { return nil }
            return switch content.ValueKind {
                case JsonValueKind.Null: NullContent()
                case JsonValueKind.String: TextContent(content.GetString()!!)
                case JsonValueKind.Array: ReadParts(content)
                case JsonValueKind.Object:
                    if role == MessageRole.System || role == MessageRole.Developer { ReadSystemBlocks(content) }
                    else { throw JsonException("Invalid canonical message content.") }
                default: throw JsonException("Invalid canonical message content.")
            }
        }

        private func ReadSystemBlocks(content JsonElement) SegmentedSystemContent {
            let blocks = List[SystemBlock]()
            let values = content.GetProperty("blocks")
            for block in values.EnumerateArray() {
                let parsed = SystemBlock.FromJson(block)
                let _ = parsed.Content
                blocks.Add(parsed)
            }
            return SegmentedSystemContent(blocks.AsReadOnly())
        }

        private func ReadParts(value JsonElement) PartsContent {
            let parts = List[ContentPart]()
            for part in value.EnumerateArray() {
                let cache = ProjectionField.Member(part, "cache_control")
                let marker = if cache.ValueKind == JsonValueKind.Object { cache.Clone() } else { nil }
                parts.Add(switch ReadRequiredString(part, "type") {
                    case "text": TextPart(ReadRequiredString(part, "text"), marker)
                    case "image_url": ReadImage(part.GetProperty("image_url"), marker)
                    case "file": ReadFile(part.GetProperty("file"), marker)
                    case "tool_reference": ToolReferencePart(ReadRequiredString(part, "tool_name"))
                    default: throw JsonException("Unknown canonical content part.")
                })
            }
            return PartsContent(parts.AsReadOnly())
        }

        private func ReadImage(value JsonElement, marker JsonElement?) ImagePart ->
            ImagePart(ReadRequiredString(value, "url"), ReadString(value, "detail"), marker, ReadString(value, "description"),
                ProjectionField.Flag(value, "galaxyScreenshot") == true)

        private func ReadFile(value JsonElement, marker JsonElement?) FilePart ->
            FilePart(ReadRequiredString(value, "filename"), ReadRequiredString(value, "file_data"), ProjectionField.Text(value, "title"),
                ProjectionField.Flag(value, "citations") ?? ProjectionField.Flag(ProjectionField.Member(value, "citations"), "enabled"),
                marker)

        private func WriteContent(writer Utf8JsonWriter, content MessageContent, modelVisible bool, imageMetadata bool) {
            switch content {
                case _ is NullContent: writer.WriteNullValue()
                case text is TextContent: writer.WriteStringValue(text.Value)
                case parts is PartsContent: {
                    writer.WriteStartArray()
                    for part in parts.Value { WritePart(writer, part, modelVisible, imageMetadata) }
                    writer.WriteEndArray()
                }
                case system is SegmentedSystemContent: {
                    writer.WriteStartObject()
                    writer.WriteStartArray("blocks")
                    for block in system.Blocks { ModelVisibleJson.Write(writer, block.Raw, modelVisible) }
                    writer.WriteEndArray()
                    writer.WriteEndObject()
                }
            }
        }

        private func WritePart(writer Utf8JsonWriter, part ContentPart, modelVisible bool, imageMetadata bool) {
            writer.WriteStartObject()
            switch part {
                case text is TextPart: {
                    writer.WriteString("type", "text")
                    writer.WriteString("text", text.Text)
                }
                case image is ImagePart: {
                    writer.WriteString("type", "image_url")
                    writer.WriteStartObject("image_url")
                    writer.WriteString("url", image.Url)
                    WriteString(writer, "detail", image.Detail)
                    if !modelVisible || imageMetadata {
                        WriteString(writer, "description", image.Description)
                        if image.Screenshot { writer.WriteBoolean("galaxyScreenshot", true) }
                    }
                    if imageMetadata && image.SourceImageIndex is int32 source {
                        writer.WriteNumber(ChatCompletionsConverter.SourceImageIndexField, source)
                    }
                    writer.WriteEndObject()
                }
                case file is FilePart: {
                    writer.WriteString("type", "file")
                    writer.WriteStartObject("file")
                    writer.WriteString("filename", file.Filename)
                    writer.WriteString("file_data", file.FileData)
                    WriteString(writer, "title", file.Title)
                    if let citations = file.CitationsEnabled { writer.WriteBoolean("citations", citations) }
                    writer.WriteEndObject()
                }
                case tool is ToolReferencePart: {
                    writer.WriteString("type", "tool_reference")
                    writer.WriteString("tool_name", tool.ToolName)
                }
            }
            if let marker = part.CacheControl {
                writer.WritePropertyName("cache_control")
                ModelVisibleJson.Write(writer, marker, modelVisible)
            }
            writer.WriteEndObject()
        }

        private func ReadRequiredString(value JsonElement, key string) string ->
            ReadString(value, key) ?? throw JsonException("Canonical JSON requires '${key}'.")

        private func ReadString(value JsonElement, key string) string? ->
            if value.TryGetProperty(key, out let field) { field.GetString() } else { nil }

        private func ReadObject(value JsonElement, key string) JsonElement? {
            if !value.TryGetProperty(key, out let field) || field.ValueKind == JsonValueKind.Null { return nil }
            if field.ValueKind != JsonValueKind.Object { throw JsonException("Expected an object for '${key}'.") }
            return field
        }

        private func ReadArray(value JsonElement, key string) IReadOnlyList[JsonElement]? {
            if !value.TryGetProperty(key, out let field) || field.ValueKind == JsonValueKind.Null { return nil }
            if field.ValueKind != JsonValueKind.Array { throw JsonException("Expected an array for '${key}'.") }
            let items = List[JsonElement]()
            for item in field.EnumerateArray() { items.Add(item.Clone()) }
            return items.AsReadOnly()
        }

        private func WriteString(writer Utf8JsonWriter, key string, value string?) {
            if value != nil { writer.WriteString(key, value) }
        }

        private func WriteArray(writer Utf8JsonWriter, key string, values IReadOnlyList[JsonElement]?, modelVisible bool) {
            if values == nil { return }
            writer.WriteStartArray(key)
            for value in values { ModelVisibleJson.Write(writer, value, modelVisible, nativeToolInputs: true) }
            writer.WriteEndArray()
        }
    }
}
