package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Network
import System
import System.Collections.Concurrent
import System.Text.RegularExpressions

internal enum ChatThinkingControl { None, ReasoningEffort, Think, TemplateKwargs }

internal data class ChatCompletionFacts(Effort CatalogEffort?, ThinkingBudget int32?, Temperature float64?, Seed int64?,
                                        ServerKind string?, Custom bool, HostedTemperatureOne bool, OpenRouter bool,
                                        ModelId string, Stream bool, ThinkingControl ChatThinkingControl,
                                        DropTemplateKwargs bool)

// The thinking-off wire controls a local server rejected, remembered for the process lifetime.
internal sealed class ChatThinkingControlSupport {
    private let rejected ConcurrentDictionary[(string, ChatThinkingControl), bool] =
        ConcurrentDictionary[(string, ChatThinkingControl), bool]()

    internal func IsRejected(server string, control ChatThinkingControl) bool -> rejected.ContainsKey((server, control))

    internal func Reject(server string, control ChatThinkingControl) { rejected[(server, control)] = true }

    internal func Select(server string, serverKind string?) ChatThinkingControl -> switch serverKind {
        case "ollama":
            if !IsRejected(server, ChatThinkingControl.ReasoningEffort) { ChatThinkingControl.ReasoningEffort }
            else if !IsRejected(server, ChatThinkingControl.Think) { ChatThinkingControl.Think }
            else { ChatThinkingControl.None }
        case "llama-server":
            if !IsRejected(server, ChatThinkingControl.TemplateKwargs) { ChatThinkingControl.TemplateKwargs }
            else { ChatThinkingControl.None }
        default: ChatThinkingControl.None
    }

    shared {
        // Two providers that name the same server share its memo; the server kind keeps unrelated controls apart.
        internal func ServerIdentity(baseUrl string, serverKind string?) string {
            if !Uri.TryCreate(baseUrl.Trim(), UriKind.Absolute, out let uri) || uri.Scheme is not ("http" or "https") ||
                uri.Host.Length == 0 {
                throw ArgumentException("Expected an absolute HTTP(S) base URL.", nameof(baseUrl))
            }
            let normalized = uri.GetComponents(UriComponents.SchemeAndServer | UriComponents.Path, UriFormat.UriEscaped).TrimEnd('/')
            return (serverKind ?? "") + " " + normalized
        }

        internal func FieldName(control ChatThinkingControl) string? -> switch control {
            case ChatThinkingControl.ReasoningEffort: "reasoning_effort"
            case ChatThinkingControl.Think: "think"
            case ChatThinkingControl.TemplateKwargs: "chat_template_kwargs"
            default: nil
        }

        internal func Rejects(status int32, error WireError, control ChatThinkingControl) bool {
            if status != 400 { return false }
            guard let field = FieldName(control) else { return false }
            // A server that names the offending field is trusted over its message text.
            if !string.IsNullOrEmpty(error.Param) { return error.Param == field }
            let pattern = switch control {
                case ChatThinkingControl.ReasoningEffort: reasoningRejection
                case ChatThinkingControl.Think: thinkRejection
                default: templateRejection
            }
            for message in error.RawEnvelopeMessages {
                if Names(pattern, message) { return true }
            }
            return Names(pattern, error.RawTopLevelMessage) || Names(pattern, error.EmbeddedMessage) ||
                Names(pattern, error.RawStructuredMessage) || Names(pattern, error.UnstructuredBody)
        }

        // A custom OpenAI-compatible provider: an openai provider off api.openai.com, local_model, or a local server.
        internal func IsCustomProvider(type string, baseUrl string, local bool) bool ->
            local || type == ProviderType.LocalModel || (type == ProviderType.OpenAi && !IsOpenAiHost(baseUrl))

        internal func IsHostedOpenAi(type string) bool -> type == ProviderType.OpenAi || type == ProviderType.Azure

        internal func IsOpenRouter(type string) bool -> type == ProviderType.OpenRouter

        private func IsOpenAiHost(baseUrl string) bool ->
            Uri.TryCreate(baseUrl.Trim(), UriKind.Absolute, out let uri) &&
            string.Equals(uri.Host, "api.openai.com", StringComparison.OrdinalIgnoreCase)

        private func Names(pattern Regex, text string?) bool -> text != nil && pattern.IsMatch(text)

        // Ollama names the effort field "reasoning" and the think switch "thinking" in its errors.
        private let reasoningRejection Regex = FieldRejection("reasoning_effort|reasoning")
        private let thinkRejection Regex = FieldRejection("think|thinking")
        private let templateRejection Regex = FieldRejection("chat_template_kwargs")

        // Matches only a message that rejects the field itself, such as "unknown field \"think\"",
        // "Unsupported param: chat_template_kwargs", "invalid reasoning value" or "think is not supported".
        private func FieldRejection(tokens string) Regex {
            let field = "[\"'`\\\\]*(?<![\\w-])(?:$tokens)(?![\\w-])[\"'`\\\\]*"
            let noun = "(?:field|param|parameter|argument|property|key|option)s?"
            return Regex(
                "\\b(?:unknown|unsupported|unrecognized|unrecognised|invalid|unexpected|extra)\\s+(?:$noun\\s*[:=]?\\s*)?$field" +
                "|$field\\s+(?:(?:$noun|value)\\s+)?(?:is\\s+)?(?:not\\s+(?:supported|allowed|permitted|recognized|recognised)|unsupported)",
                RegexOptions.CultureInvariant | RegexOptions.IgnoreCase, TimeSpan.FromSeconds(1))
        }
    }
}
