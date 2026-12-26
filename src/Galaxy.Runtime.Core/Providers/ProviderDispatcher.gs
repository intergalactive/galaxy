package Galaxy.Runtime.Core.Providers

import Galaxy.Base
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Net.Http
import System.Runtime.InteropServices

internal data class DispatchEndpoint(Method HttpMethod, Path string) {
    internal func Resolve(baseUrl Uri) Uri ->
        Uri(baseUrl.GetLeftPart(UriPartial.Path).TrimEnd('/') + Path + baseUrl.Query)
}

internal data class ProviderDispatchRow(Endpoint DispatchEndpoint, ApiKeyHeader string) {
    internal func Credential(apiKey string?, bearerToken string?) FetchHeader? {
        if bearerToken != nil { return FetchHeader("Authorization", "Bearer " + bearerToken) }
        if apiKey == nil { return nil }
        return FetchHeader(ApiKeyHeader, if ApiKeyHeader == "Authorization" { "Bearer " + apiKey } else { apiKey })
    }
}

internal class ProviderDispatcher {
    shared {
        private let chat ProviderDispatchRow = ProviderDispatchRow(
            DispatchEndpoint(HttpMethod.Post, ProviderEndpoint.ChatCompletions), "Authorization")
        private let messages ProviderDispatchRow = ProviderDispatchRow(
            DispatchEndpoint(HttpMethod.Post, ProviderEndpoint.Messages), "x-api-key")

        internal func Require(binding ProviderBinding, clientKind string?) ProviderDispatchRow {
            if binding.Transport == "http" {
                if binding.Kind == ProviderKind.OpenAi && clientKind == ClientKind.Chat { return chat }
                if binding.Kind == ProviderKind.Anthropic && clientKind == ClientKind.Anthropic { return messages }
            }
            throw ProviderHttpConfigurationException("The selected provider kind and transport have no dispatcher.")
        }
    }
}

internal data class ProviderUserAgent(Version string, ClientName string?, Platform string, RuntimeVersion string,
                                    Terminal string?) {
    internal func Format() string {
        let client = if string.IsNullOrWhiteSpace(ClientName) { "" } else { "client/" + Token(ClientName) + " " }
        let term = if string.IsNullOrWhiteSpace(Terminal) { "unknown" } else { Token(Terminal) }
        return "galaxy-runtime/${Token(Version)} ($client${Token(Platform)} ${Token(RuntimeVersion)}) term/$term"
    }

    private func Token(value string) string {
        let chars = value.ToCharArray()
        for i, ch in chars {
            if !(ch >= 'a' && ch <= 'z') && !(ch >= 'A' && ch <= 'Z') &&
                !(ch >= '0' && ch <= '9') && ch is not ('.' or '-' or '_' or '+') {
                chars[i] = '_'
            }
        }
        return String(chars)
    }

    shared {
        internal func Capture(clientName string?, terminal string?) ProviderUserAgent ->
            ProviderUserAgent(BuildIdentity.Version, clientName, RuntimeInformation.RuntimeIdentifier,
                Environment.Version.ToString(), terminal)
    }
}

internal class ProviderHeaders {
    shared {
        private const InteractionType string = "X-Interaction-Type"

        internal func ApplyInteractionType(headers Dictionary[string, FetchHeader], providerType string, value string?) {
            let _ = headers.Remove(InteractionType)
            if providerType == ProviderType.GitHubCopilot && value != nil {
                headers[InteractionType] = FetchHeader(InteractionType, value)
            }
        }

        internal func MessagesOwned(name string) bool -> name.ToLowerInvariant() is ("anthropic-version" or "anthropic-beta")

        internal func RuntimeOwnedName(name string, credentialHeader string) string? ->
            if string.Equals(name, credentialHeader, StringComparison.OrdinalIgnoreCase) { credentialHeader }
            else {
                switch name.ToLowerInvariant() {
                    case "x-request-id": "X-Request-Id"
                    case "x-interaction-type": InteractionType
                    case "accept": "Accept"
                    case "content-type": "Content-Type"
                    case "content-length": "Content-Length"
                    default: nil
                }
            }

        internal func IsForbidden(name string) bool ->
            name.StartsWith("X-Stainless-", StringComparison.OrdinalIgnoreCase) ||
            name.ToLowerInvariant() is ("x-goog-api-client" or "editor-version" or "editor-plugin-version" or
                "copilot-integration-id" or "copilot-harness-id" or "traceparent" or "tracestate" or
                "request-id" or "correlation-context" or "baggage")

        internal func Apply(headers Dictionary[string, FetchHeader], source IEnumerable[FetchHeader]) {
            for header in source {
                if !IsForbidden(header.Name) { headers[header.Name] = header }
            }
        }
    }
}
