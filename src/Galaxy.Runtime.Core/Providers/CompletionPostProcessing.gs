package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Strings
import System.Collections.Generic
import System.Text
import System.Text.Json

internal shared class CompletionPostProcessing {
    internal func HasVisibleOutput(message CanonicalMessage) bool ->
        (message.Content as PartsContent)?.Value.Count > 0 ||
        !string.IsNullOrEmpty((message.Content as TextContent)?.Value) || !string.IsNullOrEmpty(message.Refusal)

    internal func HasReasoning(message CanonicalMessage) bool ->
        !string.IsNullOrEmpty(message.ReasoningText) || !string.IsNullOrEmpty(message.ReasoningOpaque) ||
        !string.IsNullOrEmpty(message.EncryptedContent) || message.ReasoningBlocks?.Blocks.Count > 0

    internal func HasServerOutput(message CanonicalMessage) bool {
        if message.ServerTools != nil { return true }
        if let blocks = message.ReasoningBlocks?.OrderedBlocks {
            for block in blocks {
                if ProjectionField.Text(block, "type") is not ("text" or "thinking" or "redacted_thinking") { return true }
            }
        }
        return false
    }

    internal func ResolveResponse(response AnthropicStreamResult) AnthropicStreamResult {
        let completion = MergeChoices(response.Completion)
        let choice = completion.Choices[0]
        if choice.FinishReason == "content_filter" &&
            (response.Completion.Choices.Count > 1 || response.ToolChecks.Count > 0 || response.Completion.Choices[0].Message.ToolCalls?.Count > 0) {
            return AnthropicStreamResult(default(JsonElement), completion, []CheckedToolCall{}, []ToolCall{},
                []CanonicalMessage{}, []AnthropicToolMetadata{})
        }
        if choice.Message.ToolCalls?.Count > 0 && response.ToolChecks.Count > 0 {
            let repaired = List[ToolCall](response.ToolChecks.Count)
            for check in response.ToolChecks { repaired.Add(check.Call) }
            let merged = choice with { Message = choice.Message with { ToolCalls = repaired.AsReadOnly() } }
            return response with { Completion = completion with { Choices = []CompletionChoice{merged} } }
        }
        return response with { Completion = completion }
    }

    internal func MergeChoices(completion CanonicalCompletion) CanonicalCompletion {
        if completion.Choices.Count == 0 {
            return completion with { Choices = []CompletionChoice{
                CompletionChoice(0, CanonicalMessage(MessageRole.Assistant, nil), "stop")
            } }
        }
        if completion.Choices.Count == 1 {
            let only = completion.Choices[0]
            let message = only.Message
            if only.FinishReason == "content_filter" {
                let content = if VisibleText(message.Content) == "" { TextContent(FilteredText(message.Refusal)) } else { message.Content }
                let filtered = message with { Content = content, ToolCalls = nil,
                    ReasoningBlocks = if message.ToolCalls?.Count > 0 { nil } else { message.ReasoningBlocks } }
                return completion with { Choices = []CompletionChoice{only with { Message = filtered }} }
            }
            if string.IsNullOrEmpty(message.Refusal) || VisibleText(message.Content) != "" {
                return completion
            }
            return completion with { Choices = []CompletionChoice{
                only with { Message = message with { Content = TextContent(message.Refusal!!) } }
            } }
        }
        for choice in completion.Choices {
            let refusal = choice.Message.Refusal
            if choice.FinishReason == "content_filter" || !string.IsNullOrEmpty(refusal) {
                let text = VisibleText(choice.Message.Content)
                let visible = if text != "" { text } else { FilteredText(refusal) }
                let terminal = CanonicalMessage(MessageRole.Assistant, TextContent(visible), Refusal: refusal)
                return completion with { Choices = []CompletionChoice{CompletionChoice(choice.Index, terminal, "content_filter")} }
            }

        }
        let first = completion.Choices[0]
        let text = StringBuilder()
        let parts = List[ContentPart]()
        let reasoning = StringBuilder()
        let calls = List[ToolCall]()
        var hasParts = false
        var hitLimit = false
        var requestedTools = false
        for choice in completion.Choices {
            let message = choice.Message
            if message.Content is TextContent visible {
                let _ = text.Append(visible.Value)
                parts.Add(TextPart(visible.Value))
            } else if message.Content is PartsContent content {
                hasParts = true
                parts.AddRange(content.Value)
            }
            let _ = reasoning.Append(message.ReasoningText)
            if message.ToolCalls != nil { calls.AddRange(message.ToolCalls) }
            hitLimit = hitLimit || choice.FinishReason == "length"
            requestedTools = requestedTools || choice.FinishReason == "tool_calls"
        }
        let finish = if hitLimit { "length" } else if requestedTools || calls.Count != 0 { "tool_calls" } else { "stop" }
        let merged = first.Message with {
            Content = if hasParts { PartsContent(parts.AsReadOnly()) }
                else if text.Length != 0 { TextContent(text.ToString()) } else { first.Message.Content },
            ReasoningText = if reasoning.Length == 0 { nil } else { reasoning.ToString() },
            ReasoningBlocks = nil,
            ReasoningOpaque = nil,
            EncryptedContent = nil,
            ToolCalls = if calls.Count != 0 { calls.AsReadOnly() } else { nil }
        }
        return completion with { Choices = []CompletionChoice{CompletionChoice(first.Index, merged, finish)} }
    }

    internal func FilteredText(refusal string?) string ->
        if !string.IsNullOrEmpty(refusal) { refusal } else { InterfaceStrings.Format(StringKeys.S18_057) }

    internal func VisibleText(content MessageContent?) string {
        if let text = content as TextContent { return text.Value }
        if let parts = content as PartsContent {
            let text = StringBuilder()
            for part in parts.Value {
                if let item = part as TextPart { let _ = text.Append(item.Text) }
            }
            return text.ToString()
        }
        return ""
    }
}
