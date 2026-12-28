package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Strings
import Galaxy.Base.Network
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import System
import System.Buffers
import System.Collections.Generic
import System.Globalization
import System.Text.RegularExpressions
import System.Text.Json

internal shared class AnthropicRequest {
    private let locationStart Regex = Regex(
        "(?<url>\\bhttps?://[^\\s<>\"'`)]+)|\\$(?=[.\\[])|(?<![\\w:/])/(?=[a-z_~])|" +
        "(?<![\\w.\\]])\\[(?=\\s*(?:\"[^\"]+\"|'[^']+'|[+-]?[0-9]+)\\s*\\])|" +
        "\\b(?:[a-z_]\\w*(?=\\[|\\s+\\[\\s*[+-]?[0-9]|\\.[a-z0-9_])|" +
        "messages(?=\\s*(?:\\[|\\.(?=\\S|\\s*[0-9])|/)|['\"]\\s*\\]\\s*[.\\[]))",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)
    private let instructionLocation Regex = Regex(
        "\\G(?<![\\w.$/\\\\\\]])messages(?:\\[([0-9]+)\\]|\\.([0-9]+))(?:\\.role)?(?![\\w$\\]-]|\\s*[/\\\\\\[]|\\s*\\.(?=\\S|\\s*[0-9]))",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)
    internal const BindingBeta string = "thinking-binding-controls-2026-08-01"
    private let bindingSuffix Regex = Regex(
        "(?:^|[\\s\"'])(?<path>(?:[a-zA-Z0-9_./\\[\\]-]+\\.)?block_binding): Extra inputs are not permitted\\z",
        RegexOptions.CultureInvariant)
    private let bindingLocation Regex = Regex(
        "(?:https?://[^\\s<>\"'`)]+)|[a-zA-Z0-9_./\\[\\]-]+",
        RegexOptions.CultureInvariant)
    private let bindingFieldPath Regex = Regex(
        "\\A(?![vV][0-9]+(?:\\.[0-9]+)+\\z)[a-zA-Z_][a-zA-Z0-9_]*(?:\\[[0-9]+\\])*" +
        "(?:\\.(?:[a-zA-Z_][a-zA-Z0-9_]*(?:\\[[0-9]+\\])*|[0-9]+))+\\z",
        RegexOptions.CultureInvariant)
    private let bindingValueError Regex = Regex("\\b(?:invalid|unknown|unsupported|field) value\\b",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)

    internal func SendsThinkingBinding(wire JsonElement, headers []FetchHeader) bool {
        let thinking = ProjectionField.Member(wire, "thinking")
        if ProjectionField.Text(thinking, "type") is not ("enabled" or "adaptive") ||
            ProjectionField.Member(thinking, "block_binding").ValueKind != JsonValueKind.Object { return false }
        for header in headers {
            if !string.Equals(header.Name, "anthropic-beta", StringComparison.OrdinalIgnoreCase) { continue }
            for beta in header.Value.Split(',') {
                if beta.Trim() == BindingBeta { return true }
            }
        }
        return false
    }

    internal func RejectsThinkingBinding(error WireError) bool {
        if !IsInvalidRequest(error) { return false }
        guard let diagnostic = error.EnvelopeMessage else { return false }
        if Mentions(diagnostic, "signature") || Mentions(diagnostic, "prefix mismatch") ||
            Mentions(diagnostic, "prefix check") || Mentions(diagnostic, "prefix_mismatch") ||
            Mentions(diagnostic, "bound to a different conversation") || bindingValueError.IsMatch(diagnostic) {
            return false
        }
        let param = ProjectionField.Text(error.Error ?? default(JsonElement), "param")
        if error.Param != nil && error.Param != param { return false }
        for location in bindingLocation.Matches(diagnostic) {
            let token = location.Value.TrimEnd('.')
            if token.StartsWith("https://", StringComparison.Ordinal) || token.StartsWith("http://", StringComparison.Ordinal) {
                continue
            }
            if (token.Contains("block_binding", StringComparison.Ordinal) || bindingFieldPath.IsMatch(token) ||
                token.IndexOf('[') >= 0 || token.StartsWith("/", StringComparison.Ordinal)) &&
                !IsBindingLocation(token) { return false }
        }
        let suffix = bindingSuffix.Match(diagnostic)
        if suffix.Success {
            let path = suffix.Groups["path"].Value
            return IsBindingLocation(path) && (param == nil || param == path || param == "thinking.block_binding")
        }
        return param == "thinking.block_binding" && (Mentions(diagnostic, "unknown field") ||
            Mentions(diagnostic, "unsupported field") || Mentions(diagnostic, "extra inputs are not permitted"))
    }

    private func IsBindingLocation(path string) bool ->
        path is ("block_binding" or "thinking.block_binding" or "thinking.enabled.block_binding" or "thinking.adaptive.block_binding")

    private func IsInvalidRequest(error WireError) bool ->
        error.Status == 400 && ProjectionField.Text(error.Error ?? default(JsonElement), "type") == "invalid_request_error"

    internal func PrepareHistoryValidation(request JsonElement, options ProviderWireOptions)
        Action[IReadOnlyList[CanonicalMessage]]? {
        let maximum = AnthropicThinkingRequest.MaxTokens(request, options.MaxOutputTokens)
        if AnthropicThinkingRequest.Resolve(request, options, maximum).Type != "enabled" { return nil }
        let messages = ProjectionField.Member(request, "messages")
        if messages.ValueKind == JsonValueKind.Array {
            ValidateUnrepairedHistory(messages, options.ToolResultDocumentTypes)
        }
        return history -> {
            let unrepaired = Build(writer -> {
                writer.WriteStartArray()
                for message in history {
                    if !message.Synthetic && !message.CrossedUserBoundary {
                        CanonicalMessageJson.Write(writer, message, modelVisible: true)
                    }
                }
                writer.WriteEndArray()
            })
            ValidateUnrepairedHistory(unrepaired, options.ToolResultDocumentTypes)
        }
    }

    private func ValidateUnrepairedHistory(messages JsonElement, documents IReadOnlySet[string]?) {
        let turns = ConvertTurns(messages, documents)
        RestoreSignedResponseChunks(turns)
        if !LastAssistantToolUseLacksThinking(turns) { ValidateSignedToolResults(turns, beforeRepair: true) }
    }

    internal func ThinkingBetas(request JsonElement, options ProviderWireOptions) IReadOnlyList[string] {
        let result = List[string]()
        let thinking = AnthropicThinkingRequest.Resolve(request, options,
            AnthropicThinkingRequest.MaxTokens(request, options.MaxOutputTokens))
        thinking.AddBetas(result, options.AnthropicThinking, options.AnthropicBindingRejected)
        if result.Count != 0 && thinking.Type == "enabled" {
            let messages = ProjectionField.Member(request, "messages")
            if messages.ValueKind == JsonValueKind.Array && LastAssistantToolUseLacksThinking(
                ArrangeTurns(ConvertTurns(messages, options.ToolResultDocumentTypes), List[JsonElement](), options, true, out _)) {
                result.Clear()
            }
        }
        return result
    }

    internal func Convert(request JsonElement, options ProviderWireOptions) JsonElement {
        let system = List[JsonElement]()
        let tools = ToolDefinitions(request)
        let maximum = AnthropicThinkingRequest.MaxTokens(request, options.MaxOutputTokens)
        let thinking = AnthropicThinkingRequest.Resolve(request, options, maximum)
        let manual = thinking.Type == "enabled"
        var dropManual = false
        let turns = ArrangeHistory(request, system, options, manual, out let manualThinking)
        if turns.Count != 0 {
            dropManual = manual && LastAssistantToolUseLacksThinking(turns)
            if manualThinking && !dropManual { ValidateSignedToolResults(turns) }
            if manualThinking && !dropManual && turns.Count >= 3 {
                let last = turns.Count - 1
                if IsPlainAssistant(turns[last]) && turns[last - 1].ToolResults && HasSignedToolCall(turns[last - 2]) {
                    throw ProviderHttpConfigurationException(
                        "Anthropic manual thinking cannot continue: plain assistant text after a signed tool result would prefill the response.")
                }
            }
        }
        ApplyCacheBreakpoints(tools, system, turns, options.AnthropicCacheControl ?? options.Capabilities.AnthropicCacheControl)

        return Build(writer -> {
            writer.WriteStartObject()
            Copy(writer, request, "model")
            writer.WriteNumber("max_tokens", if manual { Math.Max(1025.0, maximum) } else { maximum })
            if system.Count != 0 {
                writer.WritePropertyName("system")
                WriteBlocks(writer, system)
            }

            writer.WriteStartArray("messages")
            for turn in turns {
                writer.WriteStartObject()
                writer.WriteString("role", turn.Role)
                writer.WritePropertyName("content")
                WriteBlocks(writer, turn.Blocks)
                writer.WriteEndObject()
            }
            writer.WriteEndArray()
            if tools.Count != 0 {
                writer.WritePropertyName("tools")
                ProviderToolDefinitions.Write(writer, tools, ClientKind.Anthropic)
                WriteToolChoice(writer, request)
            }
            if thinking.Type is ("adaptive" or "enabled") { writer.WriteNumber("temperature", 1) }
            else { Copy(writer, request, "temperature") }
            if !dropManual {
                thinking.Write(writer, options.AnthropicThinking, options.AnthropicBindingRejected, options.AnthropicBetas)
            }
            let format = ProjectionField.Member(request, "response_format")
            let schema = ProjectionField.Member(ProjectionField.Member(format, "json_schema"), "schema")
            let structured = ProjectionField.Text(format, "type") == "json_schema" && schema.ValueKind == JsonValueKind.Object
            if thinking.Effort != nil || structured {
                writer.WriteStartObject("output_config")
                if let effort = thinking.Effort { writer.WriteString("effort", effort) }
                if structured {
                    writer.WriteStartObject("format")
                    writer.WriteString("type", "json_schema")
                    writer.WritePropertyName("schema")
                    ModelVisibleJson.Write(writer, schema, stripPrivate: false)
                    writer.WriteEndObject()
                }
                writer.WriteEndObject()
            }
            writer.WriteEndObject()
        })
    }

    private let cacheMarker JsonElement = JsonElement.Parse("{\"type\":\"ephemeral\"}")
    private let longCacheMarker JsonElement = JsonElement.Parse("{\"type\":\"ephemeral\",\"ttl\":\"1h\"}")

    private func ApplyCacheBreakpoints(tools List[ToolDefinition], system List[JsonElement],
                                       turns List[AnthropicTurn], automatic bool) {
        var remaining = 4
        let marker = if UsesLongCache(tools, system, turns) { longCacheMarker } else { cacheMarker }
        if tools.Count != 0 {
            let last = tools.Count - 1
            tools[last] = tools[last] with { CacheControl = ChooseMarker(tools[last].CacheControl, automatic, marker, ref remaining) }
        }
        if system.Count != 0 {
            MarkBlock(system, 0, automatic, marker, ref remaining)
            if system.Count > 1 { MarkBlock(system, system.Count - 1, automatic, marker, ref remaining) }
        }
        var latestTurn = -1
        var latestBlock = -1
        if automatic {
            for var i = turns.Count - 1; i >= 0 && latestTurn < 0; i-- {
                let turn = turns[i]
                if turn.Role != MessageRole.User { continue }
                let blocks = turn.Blocks
                for var j = blocks.Count - 1; j >= 0; j-- {
                    let block = blocks[j]
                    let kind = ProjectionField.Text(block, "type")
                    if kind is ("text" or "image" or "document" or "tool_result") &&
                        ProjectionField.Flag(block, "cache_control") != false {
                        latestTurn = i
                        latestBlock = j
                        MarkBlock(blocks, j, true, marker, ref remaining)
                        break
                    }
                }
            }
        }
        for var i = turns.Count - 1; i >= 0; i-- {
            let blocks = turns[i].Blocks
            for var j = blocks.Count - 1; j >= 0; j-- {
                if i != latestTurn || j != latestBlock { MarkBlock(blocks, j, false, marker, ref remaining) }
                BoundToolResultContent(blocks, j, marker, ref remaining)
            }
        }
        for var i = system.Count - 2; i > 0; i-- { MarkBlock(system, i, false, marker, ref remaining) }
        for var i = tools.Count - 2; i >= 0; i-- {
            tools[i] = tools[i] with { CacheControl = ChooseMarker(tools[i].CacheControl, false, marker, ref remaining) }
        }
    }

    private func UsesLongCache(tools List[ToolDefinition], system List[JsonElement], turns List[AnthropicTurn]) bool {
        for tool in tools {
            if tool.CacheControl is JsonElement marker && ProjectionField.Text(marker, "ttl") == "1h" { return true }
        }
        for block in system {
            if IsLongCacheBlock(block) { return true }
        }
        for turn in turns {
            for block in turn.Blocks {
                if IsLongCacheBlock(block) { return true }
                if ProjectionField.Text(block, "type") == "tool_result" {
                    for part in ProjectionField.Items(block, "content") {
                        if IsLongCacheBlock(part) { return true }
                    }
                }
            }
        }
        return false
    }

    private func IsLongCacheBlock(block JsonElement) bool ->
        ProjectionField.Text(ProjectionField.Member(block, "cache_control"), "ttl") == "1h"

    private func BoundToolResultContent(blocks List[JsonElement], index int32, marker JsonElement, ref remaining int32) {
        let block = blocks[index]
        if ProjectionField.Text(block, "type") != "tool_result" { return }
        let content = ProjectionField.Member(block, "content")
        if content.ValueKind != JsonValueKind.Array { return }
        let parts = List[JsonElement](content.EnumerateArray())
        for var i = parts.Count - 1; i >= 0; i-- { MarkBlock(parts, i, false, marker, ref remaining) }
        let rendered = Build(writer -> WriteBlocks(writer, parts))
        if rendered.GetRawText() != content.GetRawText() {
            blocks[index] = ProviderRequestJson.RewriteMembers(block, []KeyValuePair[string, string?]{
                KeyValuePair[string, string?]("content", rendered.GetRawText())
            })
        }
    }

    private func MarkBlock(blocks List[JsonElement], index int32, automatic bool, marker JsonElement, ref remaining int32) {
        let block = blocks[index]
        let previous = ProjectionField.Member(block, "cache_control")
        let chosen = ChooseMarker(if previous.ValueKind == JsonValueKind.Undefined { nil } else { previous },
            automatic, marker, ref remaining)
        if chosen?.ValueKind == JsonValueKind.Object && chosen.Value.Equals(previous) { return }
        if chosen == nil && previous.ValueKind == JsonValueKind.Undefined { return }
        blocks[index] = ProviderRequestJson.RewriteMembers(block, []KeyValuePair[string, string?]{
            KeyValuePair[string, string?]("cache_control", chosen?.GetRawText())
        })
    }

    private func ChooseMarker(previous JsonElement?, automatic bool, marker JsonElement, ref remaining int32) JsonElement? {
        if remaining == 0 || previous?.ValueKind == JsonValueKind.False { return nil }
        if previous is JsonElement explicit && explicit.ValueKind == JsonValueKind.Object {
            remaining--
            let ttl = ProjectionField.Member(marker, "ttl")
            let existing = ProjectionField.Member(explicit, "ttl")
            if ttl.ValueKind == existing.ValueKind && (ttl.ValueKind == JsonValueKind.Undefined || existing.ValueEquals("1h")) {
                return explicit
            }
            return ProviderRequestJson.RewriteMembers(explicit, []KeyValuePair[string, string?]{
                KeyValuePair[string, string?]("ttl", if ttl.ValueKind == JsonValueKind.Undefined { nil } else { ttl.GetRawText() })
            })
        }
        if !automatic { return nil }
        remaining--
        return marker
    }

    private func ArrangeTurns(candidates List[AnthropicTurn], system List[JsonElement],
                              options ProviderWireOptions, manual bool, out manualThinking bool) List[AnthropicTurn] {
        let turns = List[AnthropicTurn]()
        RestoreSignedResponseChunks(candidates)
        manualThinking = manual && !LastAssistantToolUseLacksThinking(candidates)
        if manualThinking { RestoreSignedToolResultBoundaries(candidates) }
        let inlineSystem = options.Capabilities.MidConversationSystemMessages && CanKeepInstructions(candidates)
        let cache = options.AnthropicCacheControl ?? options.Capabilities.AnthropicCacheControl
        for candidate in candidates {
            if manualThinking { ValidateSignedToolReplay(candidate) }
            if candidate.Blocks.Count == 0 { continue }
            if candidate.Role == MessageRole.System {
                if candidate.LeadingInstruction || !inlineSystem { system.AddRange(candidate.Blocks) }
                else { turns.Add(candidate) }
            } else if !candidate.Compaction || !AppendCompaction(turns, candidate.Blocks) {
                AddTurn(turns, candidate, cache, manualThinking)
            }
        }
        return turns
    }

    private func LastAssistantToolUseLacksThinking(turns List[AnthropicTurn]) bool {
        var index = turns.Count
        while index > 0 {
            index--
            let turn = turns[index]
            if turn.Role != MessageRole.Assistant { continue }
            if turn.RebuiltSignedToolTurn { return false }
            if turn.Blocks.Count == 0 { continue }
            if ProjectionField.Text(turn.Blocks[0], "type") is ("thinking" or "redacted_thinking") { return false }
            for block in turn.Blocks {
                if ProjectionField.Text(block, "type") == "tool_use" { return true }
            }
            return false
        }
        return false
    }

    internal func EndsWithFinalReply(request JsonElement, options ProviderWireOptions) bool {
        let maximum = AnthropicThinkingRequest.MaxTokens(request, options.MaxOutputTokens)
        let manual = AnthropicThinkingRequest.Resolve(request, options, maximum).Type == "enabled"
        let turns = ArrangeHistory(request, List[JsonElement](), options, manual, out _)
        if turns.Count == 0 { return false }
        let last = turns[turns.Count - 1]
        if last.Role != MessageRole.Assistant { return false }
        for block in last.Blocks {
            if ProjectionField.Text(block, "type") == "tool_use" { return false }
        }
        return true
    }

    private func ArrangeHistory(request JsonElement, system List[JsonElement], options ProviderWireOptions,
                                manual bool, out manualThinking bool) List[AnthropicTurn] {
        let messages = ProjectionField.Member(request, "messages")
        if messages.ValueKind == JsonValueKind.Array {
            return ArrangeTurns(ConvertTurns(messages, options.ToolResultDocumentTypes), system, options, manual, out manualThinking)
        }
        manualThinking = false
        return List[AnthropicTurn]()
    }

    internal func HasInlineSystem(wire JsonElement) bool -> InlineSystemIndices(wire).Length != 0

    internal func InlineSystemIndices(wire JsonElement) []int32 {
        let messages = ProjectionField.Member(wire, "messages")
        if messages.ValueKind != JsonValueKind.Array { return Array.Empty[int32]() }
        let indices = List[int32]()
        var index = 0
        for message in messages.EnumerateArray() {
            if IsInlineInstruction(message) { indices.Add(index) }
            index += 1
        }
        return indices.ToArray()
    }

    private func IsInlineInstruction(message JsonElement) bool {
        if ProjectionField.Text(message, "role") != MessageRole.System || message.TryGetProperty("output_config", out _) {
            return false
        }
        let content = ProjectionField.Member(message, "content")
        if content.ValueKind != JsonValueKind.Array || content.GetArrayLength() == 0 { return false }
        for block in content.EnumerateArray() {
            if ProjectionField.Text(block, "type") != "text" || ProjectionField.Text(block, "text") == nil { return false }
        }
        return true
    }

    internal func RejectsInlineSystem(error WireError, systemIndices ([]int32)?) bool {
        if systemIndices == nil || systemIndices.Length == 0 || !IsInvalidRequest(error) { return false }
        guard let message = error.EnvelopeMessage else { return false }
        let explicitRejection = Mentions(message, "system messages are not allowed in the messages array") ||
            Mentions(message, "system messages in the messages array are not supported")
        if !explicitRejection && !Mentions(message, "unexpected role \"system\"") { return false }
        var found = false
        // Validate at every candidate start, including malformed paths rather than accepting a valid prefix.
        for location in locationStart.Matches(message) {
            if location.Groups["url"].Success { continue }
            found = true
            let path = instructionLocation.Match(message, location.Index)
            if !path.Success { return false }
            let digits = if path.Groups[1].Success { path.Groups[1].Value } else { path.Groups[2].Value }
            if !int32.TryParse(digits, NumberStyles.None, CultureInfo.InvariantCulture, out let index) ||
                Array.IndexOf(systemIndices, index) < 0 {
                return false
            }
        }
        return found || explicitRejection || Mentions(message, "input message role")
    }

    private func Mentions(message string, phrase string) bool -> message.Contains(phrase, StringComparison.OrdinalIgnoreCase)

    private func ConvertTurns(messages JsonElement, documents IReadOnlySet[string]?) List[AnthropicTurn] {
        let candidates = List[AnthropicTurn]()
        var leading = true
        for message in messages.EnumerateArray() {
            guard let role = ProjectionField.Text(message, "role") else { continue }
            let content = ProjectionField.Member(message, "content")
            if role is MessageRole.System or MessageRole.Developer {
                let instructions = InstructionBlocks(content)
                if instructions.Count != 0 {
                    candidates.Add(AnthropicTurn(MessageRole.System, instructions, LeadingInstruction: leading))
                }
                continue
            }
            if role is not (MessageRole.User or MessageRole.Assistant or MessageRole.Tool) { continue }
            if role == MessageRole.Tool {
                if let id = ProjectionField.Text(message, "tool_call_id") {
                    candidates.Add(AnthropicTurn(MessageRole.User, List[JsonElement]{ToolResult(id, content, documents)}, true,
                        ToolPairs: List[ToolPairKey]{ToolPairKey(id, ToolRecords.ReadCaller(message)?.CallerId)}))
                    leading = false
                }
            } else {
                let parts = ContentBlocks(content, role, documents)
                let toolPairs = List[ToolPairKey]()
                let (blocks, unsigned, rebuiltSignedToolTurn) = if role == MessageRole.Assistant {
                    AnthropicAssistant.Blocks(message, parts, toolPairs)
                } else { (parts, nil, false) }
                if blocks.Count != 0 || rebuiltSignedToolTurn {
                    let compaction = role == MessageRole.User && ProjectionField.Flag(message, "galaxyCompactionInstruction") == true
                    candidates.Add(AnthropicTurn(role, blocks, Compaction: compaction, UnsignedBlocks: unsigned,
                        RebuiltSignedToolTurn: rebuiltSignedToolTurn,
                        ToolPairs: toolPairs,
                        ApiCallId: ProjectionField.Text(message, "apiCallId"), ProviderId: ProjectionField.Text(message, "providerId")))
                    if blocks.Count != 0 { leading = false }
                }
            }
        }
        return candidates
    }

    private func ToolDefinitions(request JsonElement) List[ToolDefinition] {
        let definitions = List[ToolDefinition]()
        for tool in ProjectionField.Items(request, "tools") {
            if ProjectionField.Flag(tool, "defer_loading") == true { continue }
            let kind = ProjectionField.Text(tool, "type") ??
                (if ProjectionField.Member(tool, "custom").ValueKind == JsonValueKind.Object { "custom" } else { "function" })
            if kind is not ("function" or "custom") { continue }
            let nested = ProjectionField.Member(tool, kind)
            let payload = if nested.ValueKind == JsonValueKind.Object { nested } else { tool }
            let name = ProjectionField.Text(payload, "name")
            if string.IsNullOrEmpty(name) { continue }
            let description = ProjectionField.Text(payload, "description")
            let schema = ProjectionField.Member(payload, "parameters")
            let inputSchema = if schema.ValueKind == JsonValueKind.Object { schema }
                              else { ProjectionField.Member(payload, "input_schema") }
            let shape ToolShape = if kind == "custom" { CustomTool(name, description, nil) }
                else { FunctionTool(name, description, if inputSchema.ValueKind == JsonValueKind.Object { inputSchema }
                    else { JsonElement.Parse("{\"type\":\"object\",\"properties\":{}}") }, nil, nil) }
            let marker = ProjectionField.Member(tool, "cache_control")
            definitions.Add(ToolDefinition(shape, nil, nil,
                if marker.ValueKind == JsonValueKind.Undefined { nil } else { marker }))
        }
        return definitions
    }

    private func WriteToolChoice(writer Utf8JsonWriter, request JsonElement) {
        let choice = ProjectionField.Member(request, "tool_choice")
        let mode = if choice.ValueKind == JsonValueKind.String { ProjectionField.DecodeString(choice) }
                   else { ProjectionField.Text(choice, "type") }
        let parallelOff = ProjectionField.Flag(request, "parallel_tool_calls") == false
        let forced = RequestToolOptions.ReadForcedChoice(choice)
        let name = forced?.Named?.Name
        let kind = switch mode {
            case "auto": "auto"
            case "none": "none"
            case "required" or "any": "any"
            default: if name != nil { "tool" } else if mode == nil && parallelOff { "auto" } else { nil }
        }
        if kind == nil { return }
        writer.WriteStartObject("tool_choice")
        writer.WriteString("type", kind)
        if name != nil { writer.WriteString("name", name) }
        if parallelOff && kind != "none" { writer.WriteBoolean("disable_parallel_tool_use", true) }
        writer.WriteEndObject()
    }

    private func CanKeepInstructions(candidates List[AnthropicTurn]) bool {
        var previous string? = nil
        for candidate in candidates {
            if candidate.LeadingInstruction || candidate.Blocks.Count == 0 { continue }
            if candidate.Role == MessageRole.System && previous != MessageRole.User { return false }
            previous = candidate.Role
        }
        return true
    }

    private func InstructionBlocks(content JsonElement) List[JsonElement] {
        let segments = ProjectionField.Member(content, "blocks")
        if segments.ValueKind != JsonValueKind.Array { return ContentBlocks(content, MessageRole.System, nil) }
        let blocks = List[JsonElement](segments.GetArrayLength())
        for segment in segments.EnumerateArray() {
            let text = ProjectionField.Member(segment, "content")
            if text.ValueKind == JsonValueKind.String { blocks.Add(TextBlock(text, segment)) }
        }
        return blocks
    }

    private func ContentBlocks(content JsonElement, role string, documents IReadOnlySet[string]?) List[JsonElement] {
        let blocks = List[JsonElement]()
        if content.ValueKind == JsonValueKind.String {
            if role is not (MessageRole.User or MessageRole.Assistant) || !content.ValueEquals("") {
                blocks.Add(TextBlock(content))
            }
        } else if content.ValueKind == JsonValueKind.Array {
            for part in content.EnumerateArray() {
                switch ProjectionField.Text(part, "type") {
                    case "text": {
                        let text = ProjectionField.Member(part, "text")
                        if text.ValueKind == JsonValueKind.String &&
                            (role == MessageRole.System || !text.ValueEquals("")) {
                            blocks.Add(TextBlock(text, part))
                        }
                    }
                    case "image_url": {
                        if role is MessageRole.User or MessageRole.Tool {
                            blocks.Add(ImageBlock(ProjectionField.Member(part, "image_url"), part))
                        }
                    }
                    case "file": {
                        if role is MessageRole.User or MessageRole.Tool {
                            blocks.Add(DocumentBlock(ProjectionField.Member(part, "file"), part, role == MessageRole.Tool, documents))
                        }
                    }
                    case "tool_reference": {
                        if role == MessageRole.Tool {
                            if let name = ProjectionField.Text(part, "tool_name") {
                                blocks.Add(Build(writer -> {
                                    writer.WriteStartObject()
                                    writer.WriteString("type", "tool_reference")
                                    writer.WriteString("tool_name", name)
                                    writer.WriteEndObject()
                                }))
                            }
                        }
                    }
                }
            }
        }
        return blocks
    }

    private func ImageBlock(image JsonElement, part JsonElement) JsonElement {
        let url = ProjectionField.Text(image, "url") ?? ""
        if url.StartsWith("https://", StringComparison.OrdinalIgnoreCase) &&
            Uri.TryCreate(url, UriKind.Absolute, out let uri) && uri.Host.Length != 0 {
            return Build(writer -> {
                writer.WriteStartObject()
                writer.WriteString("type", "image")
                writer.WriteStartObject("source")
                writer.WriteString("type", "url")
                writer.WriteString("url", url)
                writer.WriteEndObject()
                CopyMarker(writer, part)
                writer.WriteEndObject()
            })
        }
        let (mime, data) = ReadDataUrl(url)
        let canonical = switch mime {
            case "image/jpg" or "image/pjpeg": "image/jpeg"
            case "image/x-png": "image/png"
            default: mime
        }
        if data != nil && canonical is ("image/jpeg" or "image/png" or "image/gif" or "image/webp") {
            return Build(writer -> {
                writer.WriteStartObject()
                writer.WriteString("type", "image")
                WriteSource(writer, canonical, data)
                CopyMarker(writer, part)
                writer.WriteEndObject()
            })
        }
        let text = InterfaceStrings.Format(StringKeys.S06_084, []StringSlot{StringSlot("media type", canonical)})
        return TextBlock(StringValue(text), part)
    }

    private func DocumentBlock(file JsonElement, part JsonElement, result bool, documents IReadOnlySet[string]?) JsonElement {
        let (mime, data) = ReadDataUrl(ProjectionField.Text(file, "file_data") ?? "")
        let filename = ProjectionField.Text(file, "filename") ?? ""
        if mime == "application/pdf" && data != nil && (!result || documents?.Contains(mime) == true) {
            return Build(writer -> {
                writer.WriteStartObject()
                writer.WriteString("type", "document")
                WriteSource(writer, mime, data)
                let title = ProjectionField.Text(file, "title") ?? filename
                if title.Length != 0 { writer.WriteString("title", title) }
                let citations = ProjectionField.Member(file, "citations")
                if citations.ValueKind == JsonValueKind.True || ProjectionField.Flag(citations, "enabled") == true {
                    writer.WriteStartObject("citations")
                    writer.WriteBoolean("enabled", true)
                    writer.WriteEndObject()
                }
                CopyMarker(writer, part)
                writer.WriteEndObject()
            })
        }
        let text = InterfaceStrings.Format(StringKeys.S06_085, []StringSlot{StringSlot("name value", filename)})
        return TextBlock(StringValue(text), part)
    }

    private func ReadDataUrl(url string) (string, string?) {
        if !url.StartsWith("data:", StringComparison.OrdinalIgnoreCase) { return ("unknown", nil) }
        let comma = url.IndexOf(',', 5)
        let header = if comma < 0 { url.Substring(5) } else { url.Substring(5, comma - 5) }
        let separator = header.IndexOf(';')
        let media = (if separator < 0 { header } else { header.Substring(0, separator) }).Trim().ToLowerInvariant()
        let data = if comma >= 0 && header.EndsWith(";base64", StringComparison.OrdinalIgnoreCase) {
            url.Substring(comma + 1)
        } else { nil }
        return (if media.Length == 0 { "unknown" } else { media }, data)
    }

    private func WriteSource(writer Utf8JsonWriter, mime string, data string) {
        writer.WriteStartObject("source")
        writer.WriteString("type", "base64")
        writer.WriteString("media_type", mime)
        writer.WriteString("data", data)
        writer.WriteEndObject()
    }

    private func ToolResult(id string, content JsonElement, documents IReadOnlySet[string]?) JsonElement ->
        Build(writer -> {
            writer.WriteStartObject()
            writer.WriteString("type", "tool_result")
            writer.WriteString("tool_use_id", id)
            writer.WritePropertyName("content")
            if content.ValueKind == JsonValueKind.String {
                writer.WriteRawValue(content.GetRawText(), skipInputValidation: true)
            }
            else { WriteBlocks(writer, ContentBlocks(content, MessageRole.Tool, documents)) }
            writer.WriteEndObject()
        })

    private func AppendCompaction(turns List[AnthropicTurn], instruction List[JsonElement]) bool {
        if turns.Count == 0 { return false }
        let previous = turns[turns.Count - 1]
        if !previous.ToolResults || previous.Blocks.Count == 0 { return false }
        let last = previous.Blocks.Count - 1
        let result = previous.Blocks[last]
        let content = ProjectionField.Member(result, "content")
        let blocks = List[JsonElement]()
        if content.ValueKind == JsonValueKind.Array { blocks.AddRange(content.EnumerateArray()) }
        else if content.ValueKind == JsonValueKind.String && !content.ValueEquals("") { blocks.Add(TextBlock(content)) }
        blocks.AddRange(instruction)
        previous.Blocks[last] = Build(writer -> {
            writer.WriteStartObject()
            Copy(writer, result, "type")
            Copy(writer, result, "tool_use_id")
            writer.WritePropertyName("content")
            WriteBlocks(writer, blocks)
            writer.WriteEndObject()
        })
        return true
    }

    private func RestoreSignedResponseChunks(turns List[AnthropicTurn]) {
        var start = 0
        while start < turns.Count {
            let first = turns[start]
            if first.Role != MessageRole.Assistant || string.IsNullOrEmpty(first.ApiCallId) {
                start++
                continue
            }
            var end = start
            var signed = false
            let siblings = List[AnthropicTurn]()
            let results = List[AnthropicTurn]()
            let pending = HashSet[ToolPairKey]()
            while end < turns.Count {
                let current = turns[end]
                if current.ToolResults {
                    // Pair repair may already have moved results ahead of a sibling.
                    if !pending.Remove(current.ToolPairs!![0]) { break }
                    results.Add(current)
                } else if current.Role != MessageRole.Assistant ||
                    current.ApiCallId != first.ApiCallId || current.ProviderId != first.ProviderId { break }
                else {
                    siblings.Add(current)
                    pending.UnionWith(current.ToolPairs!!)
                    signed = signed || current.UnsignedBlocks != nil || current.RebuiltSignedToolTurn
                }
                end++
            }
            if signed && siblings.Count > 1 {
                let blocks = List[JsonElement]()
                let fallback = List[JsonElement]()
                let pairs = List[ToolPairKey]()
                var rebuilt = false
                for sibling in siblings {
                    blocks.AddRange(sibling.Blocks)
                    fallback.AddRange(sibling.UnsignedBlocks ?? sibling.Blocks)
                    pairs.AddRange(sibling.ToolPairs!!)
                    rebuilt = rebuilt || sibling.RebuiltSignedToolTurn
                }
                turns.RemoveRange(start, end - start)
                turns.Insert(start, first with { Blocks = blocks, UnsignedBlocks = fallback, ToolPairs = pairs,
                    RebuiltSignedToolTurn = rebuilt })
                turns.InsertRange(start + 1, results)
                end = start + 1 + results.Count
            }
            start = end
        }
    }

    private func RestoreSignedToolResultBoundaries(turns List[AnthropicTurn]) {
        for i in 0 ... turns.Count {
            let signed = turns[i]
            if !HasSignedToolCall(signed) ||
                ProjectionField.Text(signed.Blocks[0], "type") is not ("thinking" or "redacted_thinking") { continue }
            let textStart = i + 1
            var resultStart = textStart
            while resultStart < turns.Count && IsPlainAssistant(turns[resultStart]) { resultStart++ }
            if resultStart == textStart { continue }

            let pending = PendingSignedToolPairs(signed)
            if pending == nil { continue }
            var end = resultStart
            while pending.Count != 0 && end < turns.Count && turns[end].ToolResults {
                if !pending.Remove(turns[end].ToolPairs!![0]) { break }
                end++
            }
            if pending.Count == 0 && end > resultStart && end < turns.Count &&
                turns[end].Role == MessageRole.User && !turns[end].ToolResults {
                // Only move a complete run of matching results, as in canonical tool-pair repair.
                // A following user message keeps the relocated text from becoming an assistant prefill.
                let results = turns.GetRange(resultStart, end - resultStart)
                turns.RemoveRange(resultStart, results.Count)
                turns.InsertRange(textStart, results)
            }
        }
    }

    private func IsPlainAssistant(turn AnthropicTurn) bool {
        if turn.Role != MessageRole.Assistant || turn.UnsignedBlocks != nil { return false }
        for block in turn.Blocks {
            if PlainText(block) == nil { return false }
        }
        return true
    }

    private func HasSignedToolCall(turn AnthropicTurn) bool {
        if turn.UnsignedBlocks == nil { return false }
        for block in turn.Blocks {
            if ProjectionField.Text(block, "type") == "tool_use" { return true }
        }
        return false
    }

    private func PendingSignedToolPairs(turn AnthropicTurn) HashSet[ToolPairKey]? {
        let pairs = turn.ToolPairs!!
        let pending = HashSet[ToolPairKey](pairs)
        // Caller scope is canonical metadata; the wire still identifies results by ID alone.
        let ids = HashSet[string](StringComparer.Ordinal)
        for pair in pairs {
            if !ids.Add(pair.Id) { return nil }
        }
        return pending
    }

    private func ValidateSignedToolResults(turns List[AnthropicTurn], beforeRepair bool = false) {
        for i in 0 ... turns.Count {
            let signed = turns[i]
            ValidateSignedToolReplay(signed)
            if !HasSignedToolCall(signed) { continue }
            var next = i + 1
            if beforeRepair {
                // Plain assistant text can move after the result; user text cannot.
                while next < turns.Count && IsPlainAssistant(turns[next]) { next++ }
            }
            if next == turns.Count || turns[next].Role != MessageRole.User {
                throw InvalidSignedToolResults()
            }
            let pending = PendingSignedToolPairs(signed) ?? throw InvalidSignedToolResults()
            var resultPrefix = true
            while true {
                if turns[next].ToolResults {
                    for pair in turns[next].ToolPairs!! {
                        if !resultPrefix || !pending.Remove(pair) { throw InvalidSignedToolResults() }
                    }
                } else { resultPrefix = false }
                next++
                if !beforeRepair || next == turns.Count || !turns[next].ToolResults { break }
            }
            if pending.Count != 0 { throw InvalidSignedToolResults() }
        }
    }

    private func ValidateSignedToolReplay(turn AnthropicTurn) {
        if turn.RebuiltSignedToolTurn {
            throw ProviderHttpConfigurationException(
                "Anthropic manual thinking cannot continue: a signed tool turn no longer matches its recorded blocks.")
        }
    }

    private func InvalidSignedToolResults() ProviderHttpConfigurationException ->
        ProviderHttpConfigurationException(
            "Anthropic manual thinking cannot continue: every signed tool call needs one matching tool result at the start of the immediately following user turn.")

    private func AddTurn(turns List[AnthropicTurn], current AnthropicTurn, cache bool, manualThinking bool) {
        if turns.Count != 0 {
            let last = turns.Count - 1
            let previous = turns[last]
            if previous.Role == current.Role && previous.ToolResults == current.ToolResults {
                if manualThinking && (HasSignedToolCall(previous) || HasSignedToolCall(current)) {
                    throw ProviderHttpConfigurationException(
                        "Anthropic manual thinking cannot continue: adjacent assistant messages would merge a signed tool turn and invalidate its thinking replay.")
                }
                // A signed block belongs to its original message, not to a merged turn.
                let leftBlocks = previous.UnsignedBlocks ?? previous.Blocks
                let rightBlocks = current.UnsignedBlocks ?? current.Blocks
                if previous.UnsignedBlocks != nil {
                    turns[last] = previous with { Blocks = leftBlocks, UnsignedBlocks = nil }
                }
                if !cache && leftBlocks.Count == 1 && rightBlocks.Count == 1 {
                    let left = PlainText(leftBlocks[0])
                    let right = PlainText(rightBlocks[0])
                    if left != nil && right != nil {
                        leftBlocks[0] = TextBlock(StringValue(left + "\n\n\n" + right))
                        return
                    }
                }
                leftBlocks.AddRange(rightBlocks)
                if previous.ToolResults { previous.ToolPairs!!.AddRange(current.ToolPairs!!) }
                if leftBlocks.Count == 0 { turns.RemoveAt(last) }
                return
            }
        }
        turns.Add(current)
    }

    private func PlainText(block JsonElement) string? ->
        if ProjectionField.Text(block, "type") == "text" && block.GetPropertyCount() == 2 {
            ProjectionField.Text(block, "text")
        } else { nil }

    private func TextBlock(text JsonElement, marker JsonElement = default(JsonElement)) JsonElement ->
        Build(writer -> {
            writer.WriteStartObject()
            writer.WriteString("type", "text")
            writer.WritePropertyName("text")
            writer.WriteRawValue(text.GetRawText(), skipInputValidation: true)
            CopyMarker(writer, marker)
            writer.WriteEndObject()
        })

    private func CopyMarker(writer Utf8JsonWriter, value JsonElement) {
        if ProjectionField.Member(value, "cache_control").ValueKind is (JsonValueKind.Object or JsonValueKind.False) {
            Copy(writer, value, "cache_control")
        }
    }

    private func Copy(writer Utf8JsonWriter, source JsonElement, name string) {
        let value = ProjectionField.Member(source, name)
        if value.ValueKind != JsonValueKind.Undefined {
            writer.WritePropertyName(name)
            ModelVisibleJson.Write(writer, value)
        }
    }

    private func WriteBlocks(writer Utf8JsonWriter, blocks IEnumerable[JsonElement]) {
        writer.WriteStartArray()
        for block in blocks { writer.WriteRawValue(block.GetRawText(), skipInputValidation: true) }
        writer.WriteEndArray()
    }

    private func StringValue(text string) JsonElement -> Build(writer -> writer.WriteStringValue(text))

    private func Build(write Action[Utf8JsonWriter]) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        write(writer)
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
    }

    private data class AnthropicTurn(Role string, Blocks List[JsonElement], ToolResults bool = false,
                                     LeadingInstruction bool = false, Compaction bool = false,
                                     UnsignedBlocks List[JsonElement]? = nil, RebuiltSignedToolTurn bool = false, ApiCallId string? = nil,
                                     ProviderId string? = nil, ToolPairs List[ToolPairKey]? = nil)
}
