package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Strings
import Galaxy.Base.Replay
import Galaxy.Runtime.Core.Events
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json

internal data class HistoryPreparationOptions(Wire string, ProviderType string, WireModel string, Vision bool,
                                              CustomTools bool = false,
                                              IdStyle ToolCallIdStyle = ToolCallIdStyle.Standard,
                                              SourceProviderType Func[string, string?]? = nil)

internal shared class HistoryPreparation {
    private const FallbackImageLimit int32 = 50

    internal func WriteMessages(writer Utf8JsonWriter, history ImmutableList[CanonicalMessage],
                                options HistoryPreparationOptions, images RequestImageOrigins? = nil) {
        writer.WriteStartArray()
        for message in Prepare(history, options, images) { CanonicalMessageJson.Write(writer, message, modelVisible: true) }
        writer.WriteEndArray()
    }

    internal func PrepareRequest(body JsonElement, conversation SessionEventCore.RunConversation?,
                                 options HistoryPreparationOptions, publishedPrompt string? = nil,
                                 images RequestImageOrigins? = nil) JsonElement {
        if body.ValueKind != JsonValueKind.Object { return body }
        let hasMessages = body.TryGetProperty("messages", out _)
        if !hasMessages && conversation == nil && publishedPrompt == nil && !body.TryGetProperty("tools", out _) { return body }
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        for field in body.EnumerateObject() {
            writer.WritePropertyName(field.Name)
            if field.NameEquals("messages") && (field.Value.ValueKind == JsonValueKind.Array || publishedPrompt != nil) {
                let messages = ImmutableList.CreateBuilder[CanonicalMessage]()
                if publishedPrompt != nil { messages.Add(CanonicalMessage(MessageRole.System, TextContent(publishedPrompt))) }
                if field.Value.ValueKind == JsonValueKind.Array {
                    for message in field.Value.EnumerateArray() { messages.Add(CanonicalMessageJson.Read(message)) }
                }
                WriteMessages(writer, messages.ToImmutable(), options, images)
            } else if field.NameEquals("tools") && field.Value.ValueKind == JsonValueKind.Array {
                WriteTools(writer, field.Value, options.Wire)
            } else { writer.WriteRawValue(field.Value.GetRawText(), skipInputValidation: true) }
        }
        if !hasMessages && (conversation != nil || publishedPrompt != nil) {
            writer.WritePropertyName("messages")
            if conversation != nil { conversation.WriteModelMessages(writer, options: options, images: images) }
            else { WriteMessages(writer, ImmutableList.Create(CanonicalMessage(MessageRole.System, TextContent(publishedPrompt!!))), options, images) }
        }
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
    }

    private func WriteTools(writer Utf8JsonWriter, tools JsonElement, wire string) {
        writer.WriteStartArray()
        for tool in tools.EnumerateArray() {
            writer.WriteRawValue(SanitizeRequestTool(tool, wire).GetRawText(), skipInputValidation: true)
        }
        writer.WriteEndArray()
    }

    private func SanitizeRequestTool(tool JsonElement, wire string) JsonElement {
        if tool.ValueKind != JsonValueKind.Object { return tool }
        let nested = tool.TryGetProperty("function", out let function)
        if !nested {
            let kind = ProjectionField.Text(tool, "type") ??
                (if tool.TryGetProperty("custom", out _) { "custom" } else { "function" })
            if kind != "function" || string.IsNullOrEmpty(ProjectionField.Text(tool, "name")) { return tool }
        }
        let definition = if nested { function } else { tool }
        if definition.ValueKind != JsonValueKind.Object || !definition.TryGetProperty("parameters", out let schema) { return tool }
        let clean = SanitizeSchema(schema, wire)
        let item = ProviderRequestJson.RewriteMembers(definition,
            []KeyValuePair[string, string?]{KeyValuePair[string, string?]("parameters", clean.GetRawText())})
        return if nested {
            ProviderRequestJson.RewriteMembers(tool,
                []KeyValuePair[string, string?]{KeyValuePair[string, string?]("function", item.GetRawText())})
        } else { item }
    }

    internal func Prepare(history ImmutableList[CanonicalMessage], options HistoryPreparationOptions, images RequestImageOrigins? = nil)
        IReadOnlyList[CanonicalMessage] {
        let chunks = AssistantChunkCoalescer.Coalesce(history, options.Wire)
        let repaired = ModelConversation.RepairToolPairs(chunks.ToImmutableList()).Messages
        let placed = PlaceInstructions(repaired, options)
        let projected = List[CanonicalMessage](placed.Count)
        let sources = List[MessageContent?](placed.Count)
        var imageCount = 0
        for message in placed {
            let current = ProjectProviderHistory(message, options)
            let content = ProjectImages(current, options.Vision, ref imageCount)
            sources.Add(current.Content)
            projected.Add(if object.ReferenceEquals(content, current.Content) {
                current
            } else { current with { Content = content } })
        }
        let style = if options.Wire == ClientKind.Chat { options.IdStyle } else { ToolCallIdStyle.Standard }
        let remapped = ToolCallIds.Remap(projected, options.Wire, style)
        return if options.Wire == ClientKind.Chat { RelocateToolImages(remapped, sources, images) } else { remapped }
    }

    private func RelocateToolImages(history IReadOnlyList[CanonicalMessage], sources List[MessageContent?],
                                    images RequestImageOrigins?) IReadOnlyList[CanonicalMessage] {
        let output = List[CanonicalMessage](history.Count)
        let calls = List[string]()
        var i = 0
        while i < history.Count {
            let message = history[i]
            if message.Role != MessageRole.Tool {
                if message.Role == MessageRole.Assistant {
                    calls.Clear()
                    if let tools = message.ToolCalls { for tool in tools { calls.Add(tool.Id) } }
                }
                output.Add(message)
                i++
                continue
            }
            let results = List[string]()
            let moved = List[List[(int32, ImagePart)]]()
            while i < history.Count && history[i].Role == MessageRole.Tool {
                let current = history[i]
                results.Add(current.ToolCallId ?? "")
                let relocations = List[(int32, ImagePart)]()
                moved.Add(relocations)
                if sources[i] is PartsContent original {
                    let positions = original.Value.OfType[ImagePart]().ToArray()
                    if positions.Length != 0 {
                        images?.SourceCounts.Add(output.Count, positions.Length)
                        if current.Content is PartsContent carried {
                            let kept = List[ContentPart]()
                            var index = 0
                            for part in carried.Value {
                                if part is ImagePart image {
                                    while !Object.ReferenceEquals(positions[index], image) { index++ }
                                    relocations.Add((index, image))
                                    index++
                                } else { kept.Add(part) }
                            }
                            if relocations.Count == 0 { output.Add(current) }
                            else {
                                let content MessageContent = if kept.All(part -> part is TextPart) {
                                    TextContent(string.Join("\n", kept.OfType[TextPart]().Select(part -> part.Text)))
                                } else { PartsContent(kept.AsReadOnly()) }
                                output.Add(current with { Content = content })
                            }
                        } else { output.Add(current) }
                    } else { output.Add(current) }
                } else { output.Add(current) }
                i++
            }
            let order = ToolResultPositions.InCallOrder(calls, results)
            for resultIndex in 0 ... order.Length {
                for (imageIndex, image) in moved[order[resultIndex]] {
                    images?.Relocations.Add(output.Count, RelocatedImageOrigin(resultIndex, imageIndex))
                    let lead = TextPart(InterfaceStrings.Format(StringKeys.S06_001))
                    output.Add(CanonicalMessage(MessageRole.User, PartsContent([]ContentPart{lead, image}),
                        Durability: MessageDurability.RequestOnly))
                }
            }
        }
        return output
    }

    private func PlaceInstructions(history IReadOnlyList[CanonicalMessage], options HistoryPreparationOptions)
        IReadOnlyList[CanonicalMessage] {
        // Anthropic places instructions after filtering and converting the outgoing turns.
        if options.Wire != ClientKind.Interactions { return history }
        let system = List[CanonicalMessage]()
        let rest = List[CanonicalMessage]()
        for message in history {
            if IsInstruction(message) {
                system.Add(if message.Role == MessageRole.System { message } else { message with { Role = MessageRole.System } })
            } else { rest.Add(message) }
        }
        if system.Count > 0 {
            let text = string.Join("\n\n", system.Select(message -> InstructionText(message.Content)))
            system.Clear()
            system.Add(CanonicalMessage(MessageRole.System, TextContent(text), Durability: MessageDurability.RequestOnly))
        }
        system.AddRange(rest)
        return system
    }

    private func IsInstruction(message CanonicalMessage) bool -> message.Role is (MessageRole.System or MessageRole.Developer)

    private func InstructionText(content MessageContent?) string -> switch content {
        case text is TextContent: text.Value
        case blocks is SegmentedSystemContent: blocks.Flatten()
        case parts is PartsContent: string.Concat(parts.Value.OfType[TextPart]().Select(part -> part.Text))
        default: ""
    }

    private func ProjectProviderHistory(message CanonicalMessage, options HistoryPreparationOptions) CanonicalMessage {
        if let update = message.ToolSetUpdate {
            let additions = update.Additions.Select(definition -> SanitizeDefinition(definition, options.Wire)).ToArray()
            return message with { ToolSetUpdate = update with { Additions = additions } }
        }
        if message.Role != MessageRole.Assistant { return message }
        let family = switch options.Wire {
            case ClientKind.Responses or ClientKind.WebSocketResponses: ReasoningFamily.OpenAiResponses
            case ClientKind.Anthropic: ReasoningFamily.AnthropicMessages
            case ClientKind.Interactions: ReasoningFamily.GeminiInteractions
            case ClientKind.Chat when options.ProviderType == ProviderType.OpenRouter: ReasoningFamily.OpenRouterChat
            default: ""
        }
        let copilotChat = options.Wire == ClientKind.Chat && options.ProviderType == ProviderType.GitHubCopilot
        let source = if copilotChat {
            if let id = message.ProviderId { options.SourceProviderType?.Invoke(id) } else { nil }
        } else { nil }
        let envelope = ReasoningReplay.NativeEnvelope(message, family, options.ProviderType)
        let hosted = message.ServerTools?.ForReplay(family, options.WireModel)
        let responses = family == ReasoningFamily.OpenAiResponses
        let keepOpaque = (responses && envelope != nil) ||
            (copilotChat && source == ProviderType.GitHubCopilot && message.ReasoningBlocks == nil)
        var calls = message.ToolCalls
        if !options.CustomTools && calls != nil && calls.Any(call -> call.Input is CustomInput) {
            calls = calls.Select(FunctionFallback).ToArray()
        }
        return message with {
            ReasoningBlocks = envelope,
            ReasoningOpaque = if keepOpaque { message.ReasoningOpaque } else { nil },
            EncryptedContent = if responses && envelope != nil { message.EncryptedContent } else { nil },
            Phase = if responses { message.Phase } else { nil },
            ResponsesMessageStatus = if responses { message.ResponsesMessageStatus } else { nil },
            ServerTools = hosted,
            ToolCalls = calls
        }
    }

    private func FunctionFallback(call ToolCall) ToolCall {
        if call.Input is not CustomInput custom { return call }
        return call with {
            Input = FunctionInput(custom.Name, "{\"input\":\"" + JsonEncodedText.Encode(custom.Input).ToString() + "\"}")
        }
    }

    private func ProjectImages(message CanonicalMessage, vision bool, ref imageCount int32) MessageContent? {
        if message.Content is not PartsContent parts { return message.Content }
        var kept List[ContentPart]? = nil
        var omittedForVision = false
        for i in 0 ... parts.Value.Count {
            let part = parts.Value[i]
            if part is not ImagePart image {
                kept?.Add(part)
                continue
            }
            if IsSvg(image.Url) {
                if kept == nil { kept = List[ContentPart](parts.Value.Take(i)) }
                continue
            }
            if vision && imageCount < FallbackImageLimit {
                imageCount++
                kept?.Add(part)
                continue
            }
            if kept == nil { kept = List[ContentPart](parts.Value.Take(i)) }
            if !vision {
                omittedForVision = true
                if message.Role != MessageRole.Tool { kept.Add(TextPart(ImageOmission())) }
            }
        }
        if kept == nil { return parts }
        if omittedForVision && message.Role == MessageRole.Tool { AppendImageOmission(kept) }
        return if kept.Count == 0 { TextContent("") } else { PartsContent(kept.AsReadOnly()) }
    }

    private func IsSvg(url string) bool ->
        url.StartsWith("data:image/svg+xml;", StringComparison.OrdinalIgnoreCase) ||
        url.StartsWith("data:image/svg+xml,", StringComparison.OrdinalIgnoreCase)

    private func ImageOmission() string -> InterfaceStrings.Format("S18-013")

    private func AppendImageOmission(parts List[ContentPart]) {
        let notice = ImageOmission()
        for part in parts {
            if part is TextPart text {
                let end = text.Text.TrimEnd('\r', '\n')
                if end == notice || end.EndsWith("\n" + notice, StringComparison.Ordinal) { return }
            }
        }
        if parts.Count > 0 && parts[parts.Count - 1] is TextPart last {
            let separator = if last.Text == "" || last.Text.EndsWith('\n') { "" } else { "\n" }
            parts[parts.Count - 1] = TextPart(last.Text + separator + notice, last.CacheControl)
        } else { parts.Add(TextPart(notice)) }
    }

    internal func SanitizeSchema(schema JsonElement, wire string) JsonElement -> switch wire {
        case ClientKind.Anthropic: ToolSchemas.Anthropic(schema)
        case ClientKind.Chat or ClientKind.Responses or ClientKind.WebSocketResponses: ToolSchemas.OpenAi(schema)
        default: schema
    }

    private func SanitizeDefinition(definition ToolDefinition, wire string) ToolDefinition {
        if definition.Shape is not FunctionTool shape { return definition }
        return definition with {
            Shape = FunctionTool(shape.Name, shape.Description, SanitizeSchema(shape.Parameters, wire),
                shape.Strict, shape.OutputSchema)
        }
    }
}
