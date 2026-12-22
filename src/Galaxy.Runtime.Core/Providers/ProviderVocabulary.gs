package Galaxy.Runtime.Core.Providers

import System.Collections.Generic

internal class ClientKind {
    internal const Chat string = "chat"
    internal const Responses string = "responses"
    internal const WebSocketResponses string = "websocket_responses"
    internal const Anthropic string = "anthropic"
    internal const Interactions string = "interactions"
}

internal class ProviderType {
    internal const OpenAi string = "openai"
    internal const Azure string = "azure"
    internal const Anthropic string = "anthropic"
    internal const Google string = "google"
    internal const GoogleVertex string = "google-vertex"
    internal const OpenRouter string = "openrouter"
    internal const AnthropicBedrock string = "anthropic-bedrock"
    internal const AnthropicVertex string = "anthropic-vertex"
    internal const LocalModel string = "local_model"
    internal const GitHubCopilot string = "github-copilot"
    internal const ClaudeAgent string = "claude-agent"
}

internal class ProviderEndpoint {
    internal const ChatCompletions string = "/chat/completions"
    internal const Responses string = "/responses"
    internal const WebSocketResponses string = "ws:/responses"
    internal const Messages string = "/v1/messages"
    internal const OpenRouterMessages string = "/messages"
    internal const VertexMessages string = "/publishers/anthropic/models/{model}:streamRawPredict"
    internal const Interactions string = "/interactions"
}

internal class ModelTier {
    internal const Small string = "small"
    internal const Standard string = "standard"
    internal const Frontier string = "frontier"
}

internal class ContextTier {
    internal const Default string = "default"
    internal const LongContext string = "long_context"
}

internal class ProviderOrigin {
    internal const Local string = "local"
    internal const Remote string = "remote"
}

internal class CostBasis {
    internal const Reported string = "reported"
    internal const Estimated string = "estimated"
    internal const Free string = "free"
    internal const Plan string = "plan"
    internal const Unknown string = "unknown"
}

internal data class ModelIdentity(SelectionId string, BehaviorId string, WireModel string) {
    shared {
        internal func Resolve(providerId string, id string, modelId string?, wireModel string?) ModelIdentity ->
            ModelIdentity(providerId + "/" + id, modelId ?? id, wireModel ?? id)
    }
}

internal enum DocumentDelivery {
    Native,
    Inline
}

internal class DocumentRouting {
    shared {
        internal func Choose(mimeType string, nativeDocumentTypes IReadOnlySet[string]) DocumentDelivery ->
            if nativeDocumentTypes.Contains(mimeType) { DocumentDelivery.Native } else { DocumentDelivery.Inline }
    }
}
