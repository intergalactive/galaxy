package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Strings
import System.Collections.Generic
import System.Text
import System.Text.Json

internal shared class CompletionPostProcessing {
    internal func ResolveResponse(response AnthropicStreamResult) AnthropicStreamResult {
        let completion = MergeChoices(response.Completion)
        if response.Completion.Choices.Count > 1 && completion.Choices[0].FinishReason == "content_filter" {
            return AnthropicStreamResult(default(JsonElement), completion, []CheckedToolCall{}, []ToolCall{},
                []CanonicalMessage{}, []AnthropicToolMetadata{})
        }
        return response with { Completion = completion }
    }

    internal func MergeChoices(completion CanonicalCompletion) CanonicalCompletion {
        if completion.Choices.Count <= 1 { return completion }
        for choice in completion.Choices {
            let refusal = choice.Message.Refusal
            if choice.FinishReason == "content_filter" || !string.IsNullOrEmpty(refusal) {
                let text = VisibleText(choice.Message.Content)
                let visible = if text != "" { text }
                    else if !string.IsNullOrEmpty(refusal) { refusal }
                    else { InterfaceStrings.Format(StringKeys.S18_057) }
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
