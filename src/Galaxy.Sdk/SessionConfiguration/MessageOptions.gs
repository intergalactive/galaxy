package Galaxy.Sdk

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Text.Json

public sealed class MessageOptions {
    public prop Prompt string
    public prop Attachments IReadOnlyList[SendAttachment]?
    public prop Mode string?
    public prop AgentMode string?
    public prop DisplayPrompt string?
    public prop ClientTurnId string?
    public prop RequestHeaders IReadOnlyDictionary[string, string]?
    public prop ReasoningEffort string?
    public prop Prepend bool?
    public prop Wait bool?
    public prop RequiredTool string?
    public prop ResponseSchema JsonElement?
    public prop Traceparent string?
    public prop Tracestate string?

    public init(prompt string) {
        Prompt = prompt ?? throw ArgumentNullException(nameof(prompt))
    }
}
