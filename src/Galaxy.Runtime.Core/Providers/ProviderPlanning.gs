package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core
import System
import System.Collections.Frozen
import System.Collections.Generic

internal enum ProviderKind {
    OpenAi, AzureOpenAi, Anthropic, Google, GoogleVertex, OpenRouter, GitHubCopilot,
    ClaudeAgent, AnthropicBedrock, AnthropicVertex, LocalModel
}

internal data class ProviderBinding(Type string, Kind ProviderKind, WireApi string, Transport string) {
    internal prop UsesModelTransport bool -> Kind != ProviderKind.ClaudeAgent

    internal prop UsesResponsesApi bool ->
        WireApi == "responses" && Kind is (ProviderKind.OpenAi or ProviderKind.AzureOpenAi or ProviderKind.OpenRouter)
}

internal data class ProviderRoute(ClientKind string?, EndpointPath string?, NativeDocumentTypes IReadOnlySet[string],
                                  ToolResultDocumentTypes IReadOnlySet[string]) {
    internal prop SystemMessages SystemMessageKind -> ProviderPlanning.SystemMessagesFor(ClientKind)

    internal func NativeDocumentDelivery(mimeType string) DocumentDelivery ->
        DocumentRouting.Choose(mimeType, NativeDocumentTypes)

    internal func RequireConverter(create Func[string, IProviderConverter?]) IProviderConverter {
        let kind = ClientKind ?? throw ProviderHttpConfigurationException("The provider has no planned wire route.")
        return create(kind) ?? throw ProviderHttpConfigurationException("The provider wire \"$kind\" has no converter.")
    }
}

internal class ProviderPlanning {
    shared {
        private let pdf FrozenSet[string] = FrozenSet.ToFrozenSet([]string{"application/pdf"}, StringComparer.OrdinalIgnoreCase)
        private let noDocuments FrozenSet[string] = FrozenSet.ToFrozenSet(Array.Empty[string]())

        internal func SystemMessagesFor(wire string?) SystemMessageKind -> switch wire {
            case ClientKind.Anthropic or ClientKind.Responses or ClientKind.WebSocketResponses: SystemMessageKind.Multiple
            case ClientKind.Chat or ClientKind.Interactions: SystemMessageKind.Single
            default: SystemMessageKind.Unspecified
        }

        internal func Bind(type string?, wireApi string?, transport string?, warn Action[string]) ProviderBinding {
            let actualType = type ?? ProviderType.OpenAi
            let kind = switch actualType {
                case ProviderType.OpenAi: ProviderKind.OpenAi
                case ProviderType.Azure: ProviderKind.AzureOpenAi
                case ProviderType.Anthropic: ProviderKind.Anthropic
                case ProviderType.Google: ProviderKind.Google
                case ProviderType.GoogleVertex: ProviderKind.GoogleVertex
                case ProviderType.OpenRouter: ProviderKind.OpenRouter
                case ProviderType.GitHubCopilot: ProviderKind.GitHubCopilot
                case ProviderType.ClaudeAgent: ProviderKind.ClaudeAgent
                case ProviderType.AnthropicBedrock: ProviderKind.AnthropicBedrock
                case ProviderType.AnthropicVertex: ProviderKind.AnthropicVertex
                case ProviderType.LocalModel: ProviderKind.LocalModel
                default: throw ProviderHttpConfigurationException("Invalid provider type.")
            }
            let anthropic = IsAnthropic(kind)
            let ignoreWire = IgnoresWireApi(kind)
            let ignoreTransport = kind == ProviderKind.GitHubCopilot
            let wire = wireApi ?? "completions"
            let actualTransport = if ignoreTransport { "http" } else { transport ?? "http" }
            if actualTransport == "websockets" {
                if kind != ProviderKind.OpenAi {
                    throw ProviderHttpConfigurationException("Provider transport \"websockets\" requires provider type \"openai\".")
                }
                if wire != "responses" {
                    throw ProviderHttpConfigurationException("Provider transport \"websockets\" requires wireApi \"responses\".")
                }
            } else if actualTransport != "http" {
                throw ProviderHttpConfigurationException("Invalid transport: must be http or websockets.")
            }
            if !ignoreWire && (wire is not ("completions" or "responses" or "messages") ||
                (wire == "messages" && kind != ProviderKind.OpenRouter)) {
                throw ProviderHttpConfigurationException("Invalid wireApi: messages is only supported on openrouter; use completions or responses.")
            }
            let ignoreLocalResponses = kind == ProviderKind.LocalModel && wire == "responses"
            if (ignoreWire && wireApi != nil) || ignoreLocalResponses { warn("Provider type \"$actualType\" ignores wireApi.") }
            if ignoreTransport && transport != nil { warn("Provider type \"$actualType\" ignores transport.") }
            let effectiveWire = if anthropic { "messages" } else if ignoreWire || ignoreLocalResponses { "completions" } else { wire }
            return ProviderBinding(actualType, kind, effectiveWire, actualTransport)
        }

        internal func Route(binding ProviderBinding, capabilities ModelClientCapabilities? = nil) ProviderRoute {
            let client string? = switch binding.Kind {
                case ProviderKind.ClaudeAgent or ProviderKind.GitHubCopilot: nil
                case ProviderKind.Anthropic or ProviderKind.AnthropicBedrock or ProviderKind.AnthropicVertex: ClientKind.Anthropic
                case ProviderKind.Google or ProviderKind.GoogleVertex: ClientKind.Interactions
                default: SelectOpenAiCompatibleClient(binding, capabilities?.WebSocketResponsesDisabled == true)
            }
            let path = if binding.Kind == ProviderKind.AnthropicVertex { ProviderEndpoint.VertexMessages }
                       else if binding.Kind == ProviderKind.OpenRouter && client == ClientKind.Anthropic {
                           ProviderEndpoint.OpenRouterMessages
                       } else { EndpointPath(client) }
            let documents = if client == ClientKind.Anthropic { pdf } else { noDocuments }
            return ProviderRoute(client, path, documents, documents)
        }

        internal func EndpointPath(clientKind string?) string? -> switch clientKind {
            case ClientKind.Chat: ProviderEndpoint.ChatCompletions
            case ClientKind.Responses or ClientKind.WebSocketResponses: ProviderEndpoint.Responses
            case ClientKind.Anthropic: ProviderEndpoint.Messages
            case ClientKind.Interactions: ProviderEndpoint.Interactions
            default: nil
        }

        internal func WireModel(sessionModelId string, providerModelId string?, wireModel string?) string ->
            if wireModel != nil && (sessionModelId == providerModelId || sessionModelId == wireModel) {
                wireModel
            } else { sessionModelId }

        internal func OutputTokenLimit(limit float64?) float64? ->
            if limit != nil && float64.IsFinite(limit) && limit >= 0.0 { limit } else { nil }

        internal func IgnoresWireApi(kind ProviderKind) bool ->
            IsAnthropic(kind) || kind is (ProviderKind.Google or ProviderKind.GoogleVertex or ProviderKind.GitHubCopilot)

        private func IsAnthropic(kind ProviderKind) bool ->
            kind is (ProviderKind.Anthropic or ProviderKind.AnthropicBedrock or ProviderKind.AnthropicVertex)

        private func SelectOpenAiCompatibleClient(binding ProviderBinding, disableWebSocket bool) string {
            if binding.Kind == ProviderKind.OpenRouter && binding.WireApi == "messages" { return ClientKind.Anthropic }
            if binding.UsesResponsesApi {
                return if binding.Transport == "websockets" && !disableWebSocket { ClientKind.WebSocketResponses }
                       else { ClientKind.Responses }
            }
            return ClientKind.Chat
        }
    }
}
