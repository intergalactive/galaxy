package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Ids
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Linq
import System.Text.Json

internal data class HistoryPreparationOptions(Wire string, ProviderType string, WireModel string, Vision bool,
                                              CustomTools bool = false,
                                              IdStyle ToolCallIdStyle = ToolCallIdStyle.Standard,
                                              SourceProviderType Func[string, string?]? = nil,
                                              ValidateToolHistory Action[IReadOnlyList[CanonicalMessage]]? = nil,
                                              OmitHistoricalBinaries bool = false, OnBinaryRemoval Action[int32]? = nil,
                                              SizeShape RequestHistoryShape? = nil, ResizeImage Func[ImagePart, ImagePart?]? = nil,
                                              InspectRemovableBinaries Action[int32]? = nil,
                                              NativeDocuments IReadOnlySet[string]? = nil, MaxPromptImages int64? = nil,
                                              EnableCitations bool? = nil)

internal shared class HistoryPreparation {
    private const FallbackImageLimit int32 = 50

    internal func WriteMessages(writer Utf8JsonWriter, history ImmutableList[CanonicalMessage],
                                options HistoryPreparationOptions) {
        let validate = options.ValidateToolHistory
        validate?.Invoke(history)
        let prepared = Prepare(history, options)
        if validate != nil && prepared.Any(message -> message.Synthetic) { validate(prepared) }
        writer.WriteStartArray()
        for message in prepared {
            CanonicalMessageJson.Write(writer, message, modelVisible: true,
                imageMetadata: options.Wire == ClientKind.Chat && message.Role == MessageRole.Tool)
        }
        writer.WriteEndArray()
    }

    internal func RequestMessages(body JsonElement, conversation SessionEventCore.RunConversation?,
                                  publishedPrompt MessageContent?, systemMessages SystemMessageKind) ImmutableList[CanonicalMessage]? {
        if body.ValueKind != JsonValueKind.Object { return nil }
        let hasMessages = body.TryGetProperty("messages", out let raw)
        if hasMessages && raw.ValueKind != JsonValueKind.Array && publishedPrompt == nil { return nil }
        if !hasMessages && conversation == nil && publishedPrompt == nil { return nil }
        let prefix = SystemPrefix(publishedPrompt, systemMessages)
        if !hasMessages && conversation != nil {
            return conversation.BuildRequestMessages(if publishedPrompt != nil { prefix } else { nil })
        }
        let messages = RequestSlotLayout()
        for message in prefix { messages.Add(RequestSlot.A, message) }
        if raw.ValueKind == JsonValueKind.Array {
            for message in raw.EnumerateArray() { messages.Add(RequestSlot.C, CanonicalMessageJson.Read(message)) }
        }
        return messages.Build()
    }

    internal func PrepareRequest(body JsonElement, conversation SessionEventCore.RunConversation?,
                                 options HistoryPreparationOptions, publishedPrompt MessageContent? = nil,
                                 systemMessages SystemMessageKind = SystemMessageKind.Unspecified,
                                 preparedTools JsonElement = default(JsonElement)) JsonElement ->
        BuildRequest(body, RequestMessages(body, conversation, publishedPrompt, systemMessages), options, preparedTools)

    internal func BuildRequest(body JsonElement, messages ImmutableList[CanonicalMessage]?,
                               options HistoryPreparationOptions, preparedTools JsonElement) JsonElement {
        if body.ValueKind != JsonValueKind.Object { return body }
        let hasMessages = body.TryGetProperty("messages", out _)
        let hasTools = body.TryGetProperty("tools", out _)
        let usePreparedTools = preparedTools.ValueKind == JsonValueKind.Array
        if messages == nil && !hasTools && !usePreparedTools { return body }
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        for field in body.EnumerateObject() {
            writer.WritePropertyName(field.Name)
            if field.NameEquals("messages") && messages != nil {
                WriteMessages(writer, messages, options)
            } else if field.NameEquals("tools") && (usePreparedTools || field.Value.ValueKind == JsonValueKind.Array) {
                WriteTools(writer, if usePreparedTools { preparedTools } else { field.Value }, options.Wire)
            } else { writer.WriteRawValue(field.Value.GetRawText(), skipInputValidation: true) }
        }
        if !hasMessages && messages != nil {
            writer.WritePropertyName("messages")
            WriteMessages(writer, messages, options)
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
        // On the ordinary final retry, freed slots can admit current images that the cap previously hid.
        let supported = options.NativeDocuments
        let indexed = if options.Wire == ClientKind.Chat { history.ConvertAll(IndexToolImages) } else { history }
        let documents = if supported != nil { FilterNativeDocuments(indexed, supported) } else { indexed }
        let filtered = if options.Wire == ClientKind.Anthropic && options.EnableCitations != nil {
            documents.ConvertAll(message -> WithDocumentCitations(message, options.EnableCitations.Value))
        } else { documents }
        let input = if options.OmitHistoricalBinaries {
            let shape = options.SizeShape ?? RequestHistoryShape()
            RequestHistoryShaping.Apply(filtered, shape with { OmitBinaryCount = int32.MaxValue },
                options.ResizeImage, options.OnBinaryRemoval, options.InspectRemovableBinaries)
        } else { filtered }
        let chunks = AssistantChunkCoalescer.Coalesce(input, options.Wire)
        let repaired = ModelConversation.RepairToolPairs(chunks.ToImmutableList(), assignRequestSlots: true).Messages
        let placed = PlaceInstructions(repaired, options)
        let selected = List[CanonicalMessage](placed.Count)
        var imageCount = 0
        for message in placed {
            let content = ProjectImages(message, options, ref imageCount)
            selected.Add(if object.ReferenceEquals(content, message.Content) {
                message
            } else { message with { Content = content } })
        }
        // Fix the image selection before removal so probes never backfill a dropped image.
        var outgoing IReadOnlyList[CanonicalMessage] = selected
        if !options.OmitHistoricalBinaries && (options.SizeShape != nil || options.InspectRemovableBinaries != nil) {
            let shape = options.SizeShape ?? RequestHistoryShape()
            outgoing = RequestHistoryShaping.Apply(selected.ToImmutableList(), shape, options.ResizeImage, options.OnBinaryRemoval,
                options.InspectRemovableBinaries)
        }
        let projected = outgoing.Select(message -> ProjectProviderHistory(message, options)).ToArray()
        let style = if options.Wire == ClientKind.Chat { options.IdStyle } else { ToolCallIdStyle.Standard }
        return ToolCallIds.Remap(projected, options.Wire, style)
    }

    internal func ReshapeForModelSwitch(history ImmutableList[CanonicalMessage], options HistoryPreparationOptions,
                                       stripReasoning bool, rewriteToolCalls bool) ImmutableList[CanonicalMessage] {
        let converted = history.ConvertAll(message -> {
            let portable = if stripReasoning &&
                (message.ReasoningBlocks != nil || message.ReasoningOpaque != nil || message.EncryptedContent != nil) {
                message with { ReasoningBlocks = nil, ReasoningOpaque = nil, EncryptedContent = nil }
            } else { message }
            if !rewriteToolCalls || message.ToolCalls == nil { return portable }
            let calls = message.ToolCalls.Select(call -> ConvertToolInput(call, options.CustomTools)).ToArray()
            return portable with { ToolCalls = calls }
        })
        if !rewriteToolCalls { return converted }
        let remapped = if options.IdStyle != ToolCallIdStyle.Standard {
            ToolCallIds.Remap(converted, options.Wire, options.IdStyle)
        } else { converted }
        let replacements = Dictionary[ToolCall, ToolCall](ReferenceEqualityComparer.Instance)
        for index in 0 ... history.Count {
            if let calls = history[index].ToolCalls {
                for i in 0 ... calls.Count { replacements[calls[i]] = remapped[index].ToolCalls!![i] }
            }
        }
        let result = ImmutableList.CreateBuilder[CanonicalMessage]()
        for message in remapped {
            let paired = message.PairedCall
            if paired != nil && replacements.TryGetValue(paired, out let replacement) {
                result.Add(message with { PairedCall = replacement, ToolCallId = replacement.Id })
            } else { result.Add(message) }
        }
        return result.ToImmutable()
    }

    private func ConvertToolInput(call ToolCall, customTools bool) ToolCall {
        if !customTools { return FunctionFallback(call) }
        if call.Input is FunctionInput input && input.Name == "apply_patch" {
            try {
                let args = JsonElement.Parse(input.Arguments, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
                if let patch = ProjectionField.Text(args, "input") {
                    return call with { Input = CustomInput(input.Name, patch) }
                }
            } catch (JsonException) { }
        }
        return call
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

    private func IndexToolImages(message CanonicalMessage) CanonicalMessage {
        if message.Role != MessageRole.Tool || message.Content is not PartsContent parts { return message }
        var index = 0
        let indexed = parts.Value.Select(part -> {
            if part is not ImagePart image { return part }
            let source = index
            index++
            return ImagePart(image.Url, image.Detail, image.CacheControl, image.Description, image.Screenshot, source)
        }).ToArray()
        return if index == 0 { message } else { message with { Content = PartsContent(indexed) } }
    }

    private func ProjectImages(message CanonicalMessage, options HistoryPreparationOptions, ref imageCount int32) MessageContent? {
        if message.Content is not PartsContent parts { return message.Content }
        let vision = options.Vision
        let limit = options.MaxPromptImages ?? FallbackImageLimit
        let tool = message.Role == MessageRole.Tool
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
            let external = tool && !image.Url.StartsWith("data:", StringComparison.OrdinalIgnoreCase)
            if vision && external && !FetchableToolImage(image, options) {
                kept ??= List[ContentPart](parts.Value.Take(i))
                kept.Add(TextPart(InterfaceStrings.Format(StringKeys.S18_016, []StringSlot{StringSlot("url", image.Url)})))
                continue
            }
            if vision && imageCount < limit {
                imageCount++
                kept?.Add(part)
                continue
            }
            if kept == nil { kept = List[ContentPart](parts.Value.Take(i)) }
            if !vision {
                omittedForVision = true
                if !tool { kept.Add(TextPart(ImageOmission())) }
            } else if tool {
                let lead = if options.Wire == ClientKind.Chat {
                    ChatCompletionsConverter.ImageLeadIn(image.Description, image.Screenshot)
                } else if external {
                    InterfaceStrings.Format(StringKeys.S18_016, []StringSlot{StringSlot("url", image.Url)})
                        .Split("\n\n", StringSplitOptions.None)[0]
                } else { image.Description ?? InterfaceStrings.Format(StringKeys.S06_001) }
                let cap = InterfaceStrings.Format(StringKeys.S18_015,
                    []StringSlot{StringSlot("max images", limit.ToString(CultureInfo.InvariantCulture))})
                kept.Add(TextPart(lead + "\n\n" + cap))
            }
        }
        if kept == nil { return parts }
        if omittedForVision && message.Role == MessageRole.Tool { AppendImageOmission(kept) }
        return if kept.Count == 0 { TextContent("") } else { PartsContent(kept.AsReadOnly()) }
    }

    private func FetchableToolImage(image ImagePart, options HistoryPreparationOptions) bool ->
        options.Wire is (ClientKind.Anthropic or ClientKind.Chat) &&
        Uri.TryCreate(image.Url, UriKind.Absolute, out let target) &&
        target.Scheme == Uri.UriSchemeHttps && target.Host.Length != 0

    private func SupportsDocument(value string, supported IReadOnlySet[string]) bool {
        if !value.StartsWith("data:", StringComparison.OrdinalIgnoreCase) { return true }
        let end = value.IndexOf(';', 5)
        return end > 5 && supported.Contains(value.Substring(5, end - 5))
    }

    internal func FilterNativeDocuments(messages ImmutableList[CanonicalMessage],
                                        supported IReadOnlySet[string]) ImmutableList[CanonicalMessage] ->
        messages.ConvertAll(message -> {
            if message.Role == MessageRole.Tool || message.Content is not PartsContent parts { return message }
            let kept = parts.Value.Where(part -> part is not FilePart file || SupportsDocument(file.FileData, supported)).ToArray()
            if kept.Length == parts.Value.Count { return message }
            return message with { Content = if kept.Length == 0 { TextContent("") } else { PartsContent(kept) } }
        })

    private func WithDocumentCitations(message CanonicalMessage, enabled bool) CanonicalMessage {
        if message.Content is not PartsContent parts || !parts.Value.Any(part -> part is FilePart) { return message }
        return message with { Content = PartsContent(parts.Value.Select(part ->
            if part is FilePart file { FilePart(file.Filename, file.FileData, file.Title, enabled, file.CacheControl) }
            else { part }).ToArray()) }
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
