package Galaxy.Runtime.Core.Providers

import System.Collections.Generic
import System.Text

internal shared class CompletionPostProcessing {
    internal func MergeChoices(completion CanonicalCompletion) CanonicalCompletion {
        if completion.Choices.Count <= 1 { return completion }
        let first = completion.Choices[0]
        let text = StringBuilder()
        let parts = List[ContentPart]()
        let reasoning = StringBuilder()
        let calls = List[ToolCall]()
        var hasParts = false
        var refusal = first.Message.Refusal
        var finish = first.FinishReason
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
            refusal = refusal ?? message.Refusal
            if choice.FinishReason == "length" || finish == nil { finish = choice.FinishReason }
        }
        if calls.Count != 0 && finish != "length" { finish = "tool_calls" }
        let merged = first.Message with {
            Content = if hasParts { PartsContent(parts.AsReadOnly()) }
                else if text.Length != 0 { TextContent(text.ToString()) } else { first.Message.Content },
            ReasoningText = if reasoning.Length == 0 { nil } else { reasoning.ToString() },
            ToolCalls = if calls.Count != 0 { calls.AsReadOnly() } else { nil },
            Refusal = refusal
        }
        return completion with { Choices = []CompletionChoice{CompletionChoice(first.Index, merged, finish)} }
    }
}
