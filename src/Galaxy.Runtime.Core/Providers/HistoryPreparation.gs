package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Ids
import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json

internal data class HistoryPreparationOptions(Wire string, ProviderType string, WireModel string, Vision bool,
                                              CustomTools bool = false,
                                              IdStyle ToolCallIdStyle = ToolCallIdStyle.Standard,
                                              SourceProviderType Func[string, string?]? = nil,
                                              ValidateToolHistory Action[IReadOnlyList[CanonicalMessage]]? = nil,
                                              OmitHistoricalBinaries bool = false, OnBinaryRemoval Action[int32]? = nil)

internal shared class HistoryPreparation {
    private const FallbackImageLimit int32 = 50

    internal func WriteMessages(writer Utf8JsonWriter, history ImmutableList[CanonicalMessage],
                                options HistoryPreparationOptions) {
        let validate = options.ValidateToolHistory
        validate?.Invoke(history)
        let outgoing = if options.OmitHistoricalBinaries { WithoutHistoricalBinaries(history, options.OnBinaryRemoval) } else { history }
        let prepared = Prepare(outgoing, options)
        if validate != nil && prepared.Any(message -> message.Synthetic) { validate(prepared) }
        writer.WriteStartArray()
        for message in prepared { CanonicalMessageJson.Write(writer, message, modelVisible: true) }
        writer.WriteEndArray()
    }

    private func WithoutHistoricalBinaries(history ImmutableList[CanonicalMessage], report Action[int32]?)
        ImmutableList[CanonicalMessage] {
        var boundary = history.Count - 1
        while boundary >= 0 && history[boundary].Role != MessageRole.User { boundary-- }
        while boundary > 0 && history[boundary - 1].Role == MessageRole.User { boundary-- }
        if boundary <= 0 { return history }
        let outgoing = ImmutableList.CreateBuilder[CanonicalMessage]()
        var removed = 0
        for i in 0 ... history.Count {
            let message = history[i]
            if i < boundary && message.Durability != MessageDurability.RequestOnly && message.ReasoningBlocks?.IsSignatureBound != true &&
                message.ServerTools == nil && message.Content is PartsContent parts {
                let kept = parts.Value.Where(part -> part is not (ImagePart or FilePart)).ToArray()
                let count = parts.Value.Count - kept.Length
                if count != 0 {
                    removed += count
                    if kept.Length == 0 && message.Role == MessageRole.User { continue }
                    outgoing.Add(message with { Content = if kept.Length == 0 { TextContent("") } else { PartsContent(kept) } })
                    continue
                }
            }
            outgoing.Add(message)
        }
        if removed != 0 { report?.Invoke(removed) }
        return if removed == 0 { history } else { outgoing.ToImmutable() }
    }

    internal func PrepareRequest(body JsonElement, conversation SessionEventCore.RunConversation?,
                                 options HistoryPreparationOptions, publishedPrompt MessageContent? = nil,
                                 systemMessages SystemMessageKind = SystemMessageKind.Unspecified,
                                 preparedTools JsonElement = default(JsonElement)) JsonElement {
        if body.ValueKind != JsonValueKind.Object { return body }
        let hasMessages = body.TryGetProperty("messages", out _)
        let hasTools = body.TryGetProperty("tools", out _)
        let usePreparedTools = preparedTools.ValueKind == JsonValueKind.Array
        if !hasMessages && conversation == nil && publishedPrompt == nil && !hasTools && !usePreparedTools { return body }
        let prefix = SystemPrefix(publishedPrompt, systemMessages)
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        for field in body.EnumerateObject() {
            writer.WritePropertyName(field.Name)
            if field.NameEquals("messages") && (field.Value.ValueKind == JsonValueKind.Array || publishedPrompt != nil) {
                let messages = RequestSlotLayout()
                for message in prefix { messages.Add(RequestSlot.A, message) }
                if field.Value.ValueKind == JsonValueKind.Array {
                    for message in field.Value.EnumerateArray() { messages.Add(RequestSlot.C, CanonicalMessageJson.Read(message)) }
                }
                WriteMessages(writer, messages.Build(), options)
            } else if field.NameEquals("tools") && (usePreparedTools || field.Value.ValueKind == JsonValueKind.Array) {
                WriteTools(writer, if usePreparedTools { preparedTools } else { field.Value }, options.Wire)
            } else { writer.WriteRawValue(field.Value.GetRawText(), skipInputValidation: true) }
        }
        if !hasMessages && (conversation != nil || publishedPrompt != nil) {
            writer.WritePropertyName("messages")
            if conversation != nil {
                conversation.WriteModelMessages(writer, options: options,
                    preparedPrefix: if publishedPrompt != nil { prefix } else { nil })
            } else {
                let messages = RequestSlotLayout()
                for message in prefix { messages.Add(RequestSlot.A, message) }
                WriteMessages(writer, messages.Build(), options)
            }
        }
        if !hasTools && usePreparedTools {
            writer.WritePropertyName("tools")
            WriteTools(writer, preparedTools, options.Wire)
        }
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
    }

    internal func SystemPrefixLength(request JsonElement) int32 {
        let messages = ProjectionField.Member(request, "messages")
        var count = 0
        if messages.ValueKind == JsonValueKind.Array {
            for message in messages.EnumerateArray() {
                if ProjectionField.Text(message, "role") != MessageRole.System { break }
                count++
            }
        }
        return count
    }

    private func SystemPrefix(prompt MessageContent?, kind SystemMessageKind) ImmutableList[CanonicalMessage] {
        if prompt is TextContent text && text.Value.Length != 0 {
            return ImmutableList.Create(CanonicalMessage(MessageRole.System, text))
        }
        if prompt is not SegmentedSystemContent segmented { return ImmutableList[CanonicalMessage].Empty }
        let nonempty = segmented.Blocks.Where(block -> block.Content.Length != 0).ToArray()
        if nonempty.Length == 0 { return ImmutableList[CanonicalMessage].Empty }
        return switch kind {
            case SystemMessageKind.Multiple:
                nonempty.Select(block -> CanonicalMessage(MessageRole.System, TextContent(block.Content))).ToImmutableList()
            case SystemMessageKind.Single: {
                let joined = string.Join("\n\n", nonempty.Select(block -> block.Content))
                ImmutableList.Create(CanonicalMessage(MessageRole.System, TextContent(joined)))
            }
            default: {
                ImmutableList.Create(CanonicalMessage(MessageRole.System, SegmentedSystemContent(nonempty)))
            }
        }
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

    internal func Prepare(history ImmutableList[CanonicalMessage], options HistoryPreparationOptions)
        IReadOnlyList[CanonicalMessage] {
        let chunks = AssistantChunkCoalescer.Coalesce(history, options.Wire)
        let repaired = ModelConversation.RepairToolPairs(chunks.ToImmutableList(), assignRequestSlots: true).Messages
        let placed = PlaceInstructions(repaired, options)
        let projected = List[CanonicalMessage](placed.Count)
        var imageCount = 0
        for message in placed {
            let current = ProjectProviderHistory(message, options)
            let content = ProjectImages(current, options.Vision, ref imageCount)
            projected.Add(if object.ReferenceEquals(content, current.Content) {
                current
            } else { current with { Content = content } })
        }
        let style = if options.Wire == ClientKind.Chat { options.IdStyle } else { ToolCallIdStyle.Standard }
        return ToolCallIds.Remap(projected, options.Wire, style)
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
            let slot = system[0].Slot
            let text = string.Join("\n\n", system.Select(message -> InstructionText(message.Content)))
            system.Clear()
            system.Add(CanonicalMessage(MessageRole.System, TextContent(text), Durability: MessageDurability.RequestOnly) with { Slot = slot })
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
            if IsSvg(image.Url) && (vision || message.Role != MessageRole.User) {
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

    private func ImageOmission() string -> InterfaceStrings.Format(StringKeys.S18_013)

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
