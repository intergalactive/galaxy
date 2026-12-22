package Galaxy.Runtime.Core

import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Linq
import System.Text.Json
import System.Threading

internal sealed class ProviderConfiguration : IDisposable {
    internal let Type string
    internal let WireApi string
    internal let BaseUrl string
    internal let ModelProvider string
    private let origin Uri
    private let configuredHeaders []FetchHeader
    private let credential FetchHeader?
    private let registration CredentialRegistration
    private var disposed int32

    private init(config ProviderConfig, type string, wireApi string, baseUrl string,
                 credential FetchHeader?, registration CredentialRegistration) {
        Type = type
        WireApi = wireApi
        BaseUrl = baseUrl
        ModelProvider = config.ModelProvider?.Value ?? type
        origin = Uri(baseUrl)
        this.credential = credential
        let copied = List[FetchHeader]()
        if let headers = config.Headers {
            for entry in headers { copied.Add(FetchHeader(entry.Key, entry.Value)) }
        }
        configuredHeaders = copied.ToArray()
        this.registration = registration
    }

    internal func BuildHeaders(target Uri, extras IEnumerable[FetchHeader]) []FetchHeader {
        ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
        if !target.IsAbsoluteUri || !EngineFetch.SameOrigin(origin, target) {
            throw ProviderHttpConfigurationException("Provider request must use the configured baseUrl origin.")
        }
        let headers = Dictionary[string, FetchHeader](StringComparer.OrdinalIgnoreCase)
        for header in configuredHeaders { headers[header.Name] = header }
        for header in extras { headers[header.Name] = header }
        if let active = credential { headers[active.Name] = active }
        return headers.Values.ToArray()
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) == 0 { registration.Dispose() }
    }

    private sealed class CredentialRegistration : IDisposable {
        private let key IDisposable?
        private let token IDisposable?

        internal init(redaction RedactionFilter, apiKey string?, bearerToken string?) {
            key = if apiKey == nil { nil } else { redaction.Register(apiKey) }
            token = if bearerToken == nil { nil } else { redaction.Register(bearerToken) }
        }

        public func Dispose() {
            token?.Dispose()
            key?.Dispose()
        }
    }

    shared {
        internal func Read(raw JsonElement, redaction RedactionFilter, warn Action[string]) ProviderConfiguration {
            let config = Decode(raw)
            return Validate(config, redaction, warn)
        }

        private func Decode(raw JsonElement) ProviderConfig {
            if raw.ValueKind != JsonValueKind.Object {
                throw ProviderHttpConfigurationException("provider must be an object.")
            }
            try {
                return JsonSerializer.Deserialize(raw, RpcJsonContext.Default.ProviderConfig) ??
                    throw ProviderHttpConfigurationException("provider must be an object.")
            } catch (error JsonException) {
                let path = error.Path ?? ""
                // Only known limit field names are reflected from the serializer.
                for field in []string{"maxPromptTokens", "maxContextWindowTokens", "maxOutputTokens", "maxConcurrentRequests"} {
                    if path == "$." + field { throw LimitError(field) }
                }
                throw ProviderHttpConfigurationException("provider contains a value of the wrong shape.")
            }
        }

        internal func Validate(config ProviderConfig, redaction RedactionFilter, warn Action[string]) ProviderConfiguration {
            let apiKey = NonEmpty(config.ApiKey)
            let token = NonEmpty(config.BearerToken)
            let registration = CredentialRegistration(redaction, apiKey, token)
            try {
                return ValidateCore(config, redaction, warn, apiKey, token, registration)
            } catch (Exception) {
                registration.Dispose()
                rethrow
            }
        }

        private func ValidateCore(config ProviderConfig, redaction RedactionFilter, warn Action[string],
                                  apiKey string?, token string?, registration CredentialRegistration) ProviderConfiguration {
            let type = config.Type?.Value ?? "openai"
            if type is not ("openai" or "azure" or "anthropic" or "google" or "google-vertex" or
                           "openrouter" or "anthropic-bedrock" or "anthropic-vertex") {
                let safeType = redaction.RedactLogText(type)
                throw ProviderHttpConfigurationException(InterfaceStrings.Format("SX-018", []StringSlot{StringSlot("type", safeType)}))
            }
            let ignoreWire = type is "anthropic" or "anthropic-bedrock" or "anthropic-vertex" or "google" or "google-vertex"
            let wire = config.WireApi?.Value ?? "completions"
            let transport = config.Transport?.Value ?? "http"
            if transport == "websockets" {
                if type != "openai" {
                    throw ProviderHttpConfigurationException("Provider transport \"websockets\" requires provider type \"openai\".")
                }
                if wire != "responses" {
                    throw ProviderHttpConfigurationException("Provider transport \"websockets\" requires wireApi \"responses\".")
                }
            } else if transport != "http" {
                throw ProviderHttpConfigurationException("Invalid transport: must be http or websockets.")
            }
            if !ignoreWire && (wire is not ("completions" or "responses" or "messages") ||
                              (wire == "messages" && type != "openrouter")) {
                throw ProviderHttpConfigurationException("Invalid wireApi: messages is only supported on openrouter; use completions or responses.")
            }
            if ignoreWire && config.WireApi != nil { warn("Provider type \"$type\" ignores wireApi.") }
            if type != "azure" && config.Azure?.ApiVersion != nil { warn("azure.apiVersion is ignored unless type is \"azure\".") }

            ValidateLimit(config.MaxPromptTokens, "maxPromptTokens")
            ValidateLimit(config.MaxContextWindowTokens, "maxContextWindowTokens")
            ValidateLimit(config.MaxOutputTokens, "maxOutputTokens")
            ValidateLimit(config.MaxConcurrentRequests, "maxConcurrentRequests")
            if let provider = config.ModelProvider {
                if provider.Value is not ("openai" or "anthropic" or "azure_openai" or "aws_bedrock" or
                    "google" or "google_vertex" or "openrouter" or "github_copilot" or "claude_agent" or
                    "ollama" or "llama_cpp" or "other") {
                    throw ProviderHttpConfigurationException("Invalid modelProvider: use a supported attribution value.")
                }
            }

            if type != "azure" && type != "openai" && token == nil && apiKey == nil &&
                NonEmpty(config.ApiKeyCommand) == nil && config.HasBearerTokenProvider != true &&
                !(type == "anthropic-bedrock" && config.Aws?.CredentialsFile != nil) &&
                !((type is "google-vertex" or "anthropic-vertex") && config.Vertex?.CredentialsFile != nil) {
                warn(InterfaceStrings.Format("SX-018", 2, []StringSlot{StringSlot("type", type)}))
            }
            if let model = config.ModelId {
                let safeModel = redaction.RedactLogText(model)
                if !ignoreWire && wire == "completions" && ProviderModelWarnings.PrefersResponses(model) {
                    warn(InterfaceStrings.Format("SX-018", 4, []StringSlot{StringSlot("model", safeModel)}))
                }
                if config.MaxPromptTokens == nil && config.MaxContextWindowTokens == nil && config.MaxOutputTokens == nil &&
                    !ProviderModelWarnings.IsKnown(model) {
                    warn("Unknown model \"$safeModel\" without explicit token limits. Using a 128,000-token prompt budget and a 200,000-token context window. See the providers help topic.")
                }
            }

            if type is not ("openai" or "anthropic") { throw Unavailable("type") }
            if transport == "websockets" { throw Unavailable("transport") }
            if !ignoreWire && wire == "responses" { throw Unavailable("wireApi") }
            if config.HasBearerTokenProvider == true { throw Unavailable("hasBearerTokenProvider") }
            if config.ApiKeyCommand != nil && token == nil { throw Unavailable("apiKeyCommand") }
            if config.Azure?.ManagedIdentity.ValueKind is not (nil or JsonValueKind.Undefined) { throw Unavailable("azure.managedIdentity") }
            if config.Vertex != nil { throw Unavailable("vertex") }
            if config.Aws != nil { throw Unavailable("aws") }
            if config.MessageThreads == true { throw Unavailable("messageThreads") }
            if config.SlotAffinity == true { throw Unavailable("slotAffinity") }
            if config.MaxConcurrentRequests != nil { throw Unavailable("maxConcurrentRequests") }
            if let kind = config.ServerKind {
                if type != "openai" || kind.Value is not ("llama-server" or "ollama" or "vllm" or "lmstudio" or "other") {
                    throw ProviderHttpConfigurationException("Invalid serverKind for the configured provider type.")
                }
            }

            let baseUrl = NormalizeBaseUrl(config.BaseUrl ?? (if type == "openai" {
                "https://api.openai.com/v1"
            } else { "https://api.anthropic.com" }))
            var credential FetchHeader? = nil
            if token != nil { credential = FetchHeader("Authorization", "Bearer " + token) }
            else if apiKey != nil {
                credential = if type == "anthropic" { FetchHeader("x-api-key", apiKey) }
                             else { FetchHeader("Authorization", "Bearer " + apiKey) }
            }
            if let current = credential, let headers = config.Headers {
                for name in headers.Keys {
                    if string.Equals(name, current.Name, StringComparison.OrdinalIgnoreCase) {
                        warn("Provider headers duplicate credential header \"${current.Name}\"; the credential takes precedence.")
                        break
                    }
                }
            }
            return ProviderConfiguration(config, type, if ignoreWire { "messages" } else { wire }, baseUrl,
                credential, registration)
        }

        private func NormalizeBaseUrl(value string) string {
            if !Uri.TryCreate(value, UriKind.Absolute, out let uri) || uri.Scheme is not ("http" or "https") ||
                uri.Host.Length == 0 || uri.UserInfo.Length != 0 {
                throw ProviderHttpConfigurationException("baseUrl must be an absolute http or https URL with a host and without user information.")
            }
            if uri.HostNameType == UriHostNameType.IPv6 && uri.DnsSafeHost.Contains('%') {
                throw ProviderHttpConfigurationException("baseUrl does not support IPv6 scope IDs.")
            }
            return uri.GetLeftPart(UriPartial.Path).TrimEnd('/') + uri.Query + uri.Fragment
        }

        private func NonEmpty(value string?) string? -> if string.IsNullOrWhiteSpace(value) { nil } else { value }

        private func ValidateLimit(value int64?, field string) {
            if value != nil && value <= 0 { throw LimitError(field) }
        }

        private func LimitError(field string) ProviderHttpConfigurationException ->
            ProviderHttpConfigurationException(InterfaceStrings.Format("SX-018", 1, []StringSlot{StringSlot("name value", field)}))

        private func Unavailable(field string) ProviderHttpConfigurationException ->
            ProviderHttpConfigurationException("Provider configuration field \"$field\" requires functionality that is not available.")
    }
}
