package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Replay
import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Tools
import System
import System.Buffers
import System.Collections.Generic
import System.Globalization
import System.Text.Json

internal data class ChatRequestProjection(Body JsonElement, Relocations IReadOnlyDictionary[int32, RelocatedImageOrigin])

internal sealed class ChatCompletionsConverter(multipleSystemMessages bool = false,
                                              multimodalToolResults bool = false,
                                              nativeToolReferences bool = false) : IProviderConverter {
    shared {
        internal const SourceImageIndexField string = "galaxySourceImageIndex"

        internal func ForModel(capabilities ModelClientCapabilities) ChatCompletionsConverter ->
            ChatCompletionsConverter(capabilities.ChatMultipleSystemMessages,
                capabilities.ChatMultimodalToolResults, capabilities.ChatNativeToolReferences)

        internal func ImageLeadIn(description string?, screenshot bool) string ->
            if screenshot { InterfaceStrings.Format(StringKeys.S06_002) }
            else if !string.IsNullOrEmpty(description) { description }
            else { InterfaceStrings.Format(StringKeys.S06_001) }
    }

    public prop SystemMessages SystemMessageKind ->
        if multipleSystemMessages { SystemMessageKind.Multiple } else { SystemMessageKind.Single }

    public func ToWireRequest(canonicalRequest JsonElement, options ProviderWireOptions) JsonElement ->
        Project(canonicalRequest).Body

    public func FromWireResponse(wireResponse JsonElement) CanonicalCompletion -> throw NotSupportedException()

    internal func Project(request JsonElement) ChatRequestProjection {
        let origins = Dictionary[int32, RelocatedImageOrigin]()
        if request.ValueKind != JsonValueKind.Object { return ChatRequestProjection(request, origins) }
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        for field in request.EnumerateObject() {
            if IsRuntimeField(field.Name) { continue }
            writer.WritePropertyName(field.Name)
            if field.NameEquals("messages") && field.Value.ValueKind == JsonValueKind.Array {
                WriteMessages(writer, field.Value, origins)
            } else if field.NameEquals("tools") && field.Value.ValueKind == JsonValueKind.Array {
                WriteTools(writer, field.Value)
            } else { WriteRaw(writer, field.Value) }
        }
        writer.WriteEndObject()
        writer.Flush()
        let body = JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
        return ChatRequestProjection(body, origins)
    }

    private func WriteMessages(writer Utf8JsonWriter, messages JsonElement, origins Dictionary[int32, RelocatedImageOrigin]) {
        let pending = List[(JsonElement, RelocatedImageOrigin)]()
        let systems = List[string]()
        if !multipleSystemMessages {
            for message in messages.EnumerateArray() {
                if ProjectionField.Text(message, "role") == MessageRole.System {
                    AddSystemText(systems, ProjectionField.Member(message, "content"))
                }
            }
        }
        var index = 0
        var resultIndex = 0
        var joined = false
        writer.WriteStartArray()
        for message in messages.EnumerateArray() {
            let role = ProjectionField.Text(message, "role")
            if role is (MessageRole.ResponsesReasoningBoundary or MessageRole.SdkToolUpdate) { continue }
            if role != MessageRole.Tool {
                FlushImages(writer, pending, origins, ref index)
                resultIndex = 0
            }
            if role == MessageRole.System {
                if multipleSystemMessages {
                    let texts = List[string]()
                    AddSystemText(texts, ProjectionField.Member(message, "content"))
                    for text in texts {
                        WriteSystem(writer, text)
                        index++
                    }
                } else if !joined && systems.Count != 0 {
                    WriteSystem(writer, string.Join("\n\n", systems))
                    joined = true
                    index++
                }
                continue
            }
            WriteMessage(writer, message, role, resultIndex, pending)
            if role == MessageRole.Tool { resultIndex++ }
            index++
        }
        FlushImages(writer, pending, origins, ref index)
        writer.WriteEndArray()
    }

    private func WriteMessage(writer Utf8JsonWriter, message JsonElement, role string?, resultIndex int32,
                              pending List[(JsonElement, RelocatedImageOrigin)]) {
        if message.ValueKind != JsonValueKind.Object {
            WriteRaw(writer, message)
            return
        }
        writer.WriteStartObject()
        let reasoning = if role == MessageRole.Assistant { ProjectionField.Text(message, "reasoning_text") } else { nil }
        for field in message.EnumerateObject() {
            if IsRuntimeField(field.Name) || field.NameEquals("reasoning_text") ||
                (reasoning != nil && field.NameEquals("reasoning_content")) { continue }
            writer.WritePropertyName(field.Name)
            if field.NameEquals("content") && field.Value.ValueKind == JsonValueKind.Array {
                if role == MessageRole.Tool { WriteToolContent(writer, field.Value, resultIndex, pending) }
                else { WriteParts(writer, field.Value) }
            } else if field.NameEquals("tool_calls") && field.Value.ValueKind == JsonValueKind.Array {
                writer.WriteStartArray()
                for call in field.Value.EnumerateArray() {
                    if call.ValueKind == JsonValueKind.Object { WriteFields(writer, call, toolCall: true) }
                    else { WriteRaw(writer, call) }
                }
                writer.WriteEndArray()
            } else { WriteRaw(writer, field.Value) }
        }
        if reasoning != nil { writer.WriteString("reasoning_content", reasoning) }
        writer.WriteEndObject()
    }

    private func WriteToolContent(writer Utf8JsonWriter, parts JsonElement, resultIndex int32,
                                  pending List[(JsonElement, RelocatedImageOrigin)]) {
        let texts = List[string]()
        let references = List[string]()
        var referencesOnly = parts.GetArrayLength() != 0
        var imageIndex = 0
        for part in parts.EnumerateArray() {
            let kind = ProjectionField.Text(part, "type")
            if kind != "tool_reference" { referencesOnly = false }
            if kind == "text" {
                if let text = ProjectionField.Text(part, "text") { texts.Add(text) }
            } else if kind == "image_url" {
                if !multimodalToolResults {
                    let metadata = ProjectionField.Member(part, "image_url")
                    let ordinal = ProjectionField.Member(metadata, SourceImageIndexField)
                    let source = if ordinal.ValueKind == JsonValueKind.Number &&
                        ordinal.TryGetInt32(out let value) && value >= 0 { value } else { imageIndex }
                    pending.Add((part, RelocatedImageOrigin(resultIndex, source)))
                }
                imageIndex++
            } else if kind == "tool_reference" {
                if let name = ProjectionField.Text(part, "tool_name") {
                    if ToolNames.Validate(name) == ToolNameValidation.Valid { references.Add(name) }
                }
            }
        }
        if referencesOnly && !nativeToolReferences {
            if references.Count == 0 { writer.WriteStringValue(InterfaceStrings.Format(StringKeys.S06_009)) }
            else {
                writer.WriteStringValue(InterfaceStrings.Format(StringKeys.S06_008,
                    []StringSlot{StringSlot("n", references.Count.ToString(CultureInfo.InvariantCulture)),
                        StringSlot("names", string.Join(", ", references))}))
            }
        } else if (imageIndex != 0 && multimodalToolResults) || (referencesOnly && nativeToolReferences) {
            WriteParts(writer, parts, filterUnreadable: true)
        } else { writer.WriteStringValue(string.Join("\n", texts)) }
    }

    private func WriteParts(writer Utf8JsonWriter, parts JsonElement, filterUnreadable bool = false) {
        writer.WriteStartArray()
        for part in parts.EnumerateArray() {
            if filterUnreadable {
                let kind = ProjectionField.Text(part, "type")
                if kind != "text" && !(kind == "image_url" && multimodalToolResults) &&
                    !(kind == "tool_reference" && nativeToolReferences) { continue }
            }
            WritePart(writer, part)
        }
        writer.WriteEndArray()
    }

    private func FlushImages(writer Utf8JsonWriter, pending List[(JsonElement, RelocatedImageOrigin)],
                             origins Dictionary[int32, RelocatedImageOrigin], ref index int32) {
        for (part, origin) in pending {
            let image = ProjectionField.Member(part, "image_url")
            let lead = ImageLeadIn(ProjectionField.Text(image, "description"), ProjectionField.Flag(image, "galaxyScreenshot") == true)
            writer.WriteStartObject()
            writer.WriteString("role", MessageRole.User)
            writer.WriteStartArray("content")
            writer.WriteStartObject()
            writer.WriteString("type", "text")
            writer.WriteString("text", lead)
            writer.WriteEndObject()
            WritePart(writer, part)
            writer.WriteEndArray()
            writer.WriteEndObject()
            origins.Add(index, origin)
            index++
        }
        pending.Clear()
    }

    private func WriteTools(writer Utf8JsonWriter, tools JsonElement) {
        writer.WriteStartArray()
        for tool in tools.EnumerateArray() {
            if ProjectionField.Flag(tool, "defer_loading") == true { continue }
            if tool.ValueKind != JsonValueKind.Object {
                WriteRaw(writer, tool)
                continue
            }
            writer.WriteStartObject()
            for field in tool.EnumerateObject() {
                if IsRuntimeField(field.Name) { continue }
                writer.WritePropertyName(field.Name)
                if field.Name is ("function" or "custom") && field.Value.ValueKind == JsonValueKind.Object {
                    WriteFields(writer, field.Value)
                } else { WriteRaw(writer, field.Value) }
            }
            writer.WriteEndObject()
        }
        writer.WriteEndArray()
    }

    private func WritePart(writer Utf8JsonWriter, part JsonElement) {
        if part.ValueKind != JsonValueKind.Object {
            WriteRaw(writer, part)
            return
        }
        writer.WriteStartObject()
        for field in part.EnumerateObject() {
            if IsRuntimeField(field.Name) { continue }
            writer.WritePropertyName(field.Name)
            if field.NameEquals("image_url") && field.Value.ValueKind == JsonValueKind.Object {
                WriteFields(writer, field.Value, stripDescription: true)
            } else { WriteRaw(writer, field.Value) }
        }
        writer.WriteEndObject()
    }

    private func WriteFields(writer Utf8JsonWriter, value JsonElement, stripDescription bool = false, toolCall bool = false) {
        writer.WriteStartObject()
        for field in value.EnumerateObject() {
            if IsRuntimeField(field.Name) || (stripDescription && field.NameEquals("description")) ||
                (toolCall && field.NameEquals("caller")) { continue }
            writer.WritePropertyName(field.Name)
            WriteRaw(writer, field.Value)
        }
        writer.WriteEndObject()
    }

    private func AddSystemText(texts List[string], content JsonElement) {
        if content.ValueKind == JsonValueKind.String {
            if let text = content.GetString() { if text.Length != 0 { texts.Add(text) } }
        } else if content.ValueKind == JsonValueKind.Array {
            for part in content.EnumerateArray() {
                if ProjectionField.Text(part, "type") == "text" {
                    if let text = ProjectionField.Text(part, "text") { if text.Length != 0 { texts.Add(text) } }
                }
            }
        } else if ProjectionField.Member(content, "blocks").ValueKind == JsonValueKind.Array {
            for block in content.GetProperty("blocks").EnumerateArray() {
                if let text = ProjectionField.Text(block, "content") { if text.Length != 0 { texts.Add(text) } }
            }
        }
    }

    private func WriteSystem(writer Utf8JsonWriter, text string) {
        writer.WriteStartObject()
        writer.WriteString("role", MessageRole.System)
        writer.WriteString("content", text)
        writer.WriteEndObject()
    }

    private func WriteRaw(writer Utf8JsonWriter, value JsonElement) ->
        writer.WriteRawValue(value.GetRawText(), skipInputValidation: true)

    private func IsRuntimeField(name string) bool ->
        name is ("reasoningBlocks" or "serverTools" or "apiCallId" or "providerId" or "phase" or
            "responses_message_status" or "encrypted_content" or "cache_control" or "defer_loading" or
            "outputTokens" or "reasoningWireField" or "responsesReasoning" or "reasoning_opaque" or
            "responses_caller" or "synthetic") ||
        name.StartsWith("galaxy", StringComparison.Ordinal) || name.StartsWith("__galaxy", StringComparison.Ordinal)
}
