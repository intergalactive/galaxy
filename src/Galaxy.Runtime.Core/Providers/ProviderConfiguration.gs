package Galaxy.Runtime.Core

import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json
import System.Threading

internal sealed class ProviderConfiguration : IDisposable {
    internal let Binding ProviderBinding
    internal prop Type string -> Binding.Type
    internal prop WireApi string -> Binding.WireApi
    internal let BaseUrl string
    internal let Origin ProviderOrigin
    internal let ModelProvider string
    private let providerModelId string?
    private let wireModel string?
    private let origin Uri
    private let configuredHeaders []FetchHeader
    private let credential FetchHeader?
    private let registration CredentialRegistration
    private let modelFamily string?
    private let policyFlags SessionFeatureFlags?
    private var disposed int32

    private init(config ProviderConfig, binding ProviderBinding, baseUrl string, origin Uri,
                 configuredHeaders []FetchHeader, credential FetchHeader?, registration CredentialRegistration,
                 modelFamily string?, policyFlags SessionFeatureFlags?) {
        Binding = binding
        BaseUrl = baseUrl
        Origin = ProviderOrigin.Classify(binding.Kind, origin, config.ServerKind?.Value)
        ModelProvider = config.ModelProvider?.Value ?? binding.Type
        providerModelId = config.ModelId
        wireModel = config.WireModel
        this.origin = origin
        this.credential = credential
        this.configuredHeaders = configuredHeaders
        this.registration = registration
        this.modelFamily = modelFamily
        this.policyFlags = policyFlags
    }

    internal func PlanModel(selectionId string, behaviorId string, sessionModelId string) ModelIdentity ->
        ModelIdentity(selectionId, behaviorId, ProviderPlanning.WireModel(sessionModelId, providerModelId, wireModel))

    internal func ResolvePolicy(behaviorId string, toolConfigOverrides ImmutableDictionary[string, JsonElement]?) ResolvedModelPolicy ->
        ModelPolicyCatalog.BuiltIn.Resolve(behaviorId, Type, origin.Host, modelFamily, flags: policyFlags?.Snapshot(),
            toolConfigOverrides: toolConfigOverrides)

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

    private sealed class CredentialRegistration(redaction RedactionFilter) : IDisposable {
        private let leases List[IDisposable] = List[IDisposable]()

        internal func Register(value string?) {
            if !string.IsNullOrWhiteSpace(value) { leases.Add(redaction.Register(value)) }
        }

        internal func RegisterHeader(name string, value string?) {
            let field = name.ToLowerInvariant()
            if value == nil || field is not ("authorization" or "x-api-key" or "api-key" or
                "x-goog-api-key" or "x-amz-security-token") { return }
            Register(value)
            let trimmed = value.Trim()
            if trimmed != value { Register(trimmed) }
            if field == "authorization" {
                let space = trimmed.IndexOfAny([]char{' ', '\t'})
                if space >= 0 {
                    let scheme = trimmed.Substring(0, space)
                    if string.Equals(scheme, "Bearer", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(scheme, "Basic", StringComparison.OrdinalIgnoreCase) {
                        Register(trimmed.Substring(space + 1).TrimStart())
                    }
                }
            }
        }

        public func Dispose() {
            for lease in leases { lease.Dispose() }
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

        internal func Validate(config ProviderConfig, redaction RedactionFilter, warn Action[string],
                               modelFamily string? = nil, flags SessionFeatureFlags? = nil) ProviderConfiguration {
            let apiKey = NonEmpty(config.ApiKey)
            let token = NonEmpty(config.BearerToken)
            let headers = config.Headers?.ToArray() ?? Array.Empty[KeyValuePair[string, string]]()
            let registration = CredentialRegistration(redaction)
            try {
                registration.Register(apiKey)
                registration.Register(token)
                for entry in headers { registration.RegisterHeader(entry.Key, entry.Value) }
                return ValidateCore(config, redaction, warn, apiKey, token, headers, registration, modelFamily, flags)
            } catch (Exception) {
                registration.Dispose()
                rethrow
            }
        }

        private func ValidateCore(config ProviderConfig, redaction RedactionFilter, warn Action[string],
                                  apiKey string?, token string?, headers []KeyValuePair[string, string],
                                  registration CredentialRegistration, modelFamily string?,
                                  flags SessionFeatureFlags?) ProviderConfiguration {
            let type = config.Type?.Value ?? "openai"
            if type is not ("openai" or "azure" or "anthropic" or "google" or "google-vertex" or
                           "openrouter" or "anthropic-bedrock" or "anthropic-vertex") {
                let safeType = redaction.RedactLogText(type)
                throw ProviderHttpConfigurationException(InterfaceStrings.Format("SX-018", []StringSlot{StringSlot("type", safeType)}))
            }
            let binding = ProviderPlanning.Bind(type, config.WireApi?.Value, config.Transport?.Value, warn)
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
                let catalog = ModelCatalog.BuiltIn
                if !ProviderPlanning.IgnoresWireApi(binding.Kind) && binding.WireApi == "completions" &&
                    catalog.PrefersResponses(model, type) {
                    warn(InterfaceStrings.Format("SX-018", 4, []StringSlot{StringSlot("model", safeModel)}))
                }
                if config.MaxPromptTokens == nil && config.MaxContextWindowTokens == nil && config.MaxOutputTokens == nil &&
                    !catalog.HasCataloguedLimits(model, type) {
                    warn("Unknown model \"$safeModel\" without explicit token limits. Using a 128,000-token prompt budget and a 200,000-token context window. See the providers help topic.")
                }
            }

            if type is not ("openai" or "anthropic") { throw Unavailable("type") }
            if binding.Transport == "websockets" { throw Unavailable("transport") }
            if binding.UsesResponsesApi { throw Unavailable("wireApi") }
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
            let origin = Uri(baseUrl)
            let configured = [headers.Length]FetchHeader
            var hostSeen = false
            for i, entry in headers {
                if let error = EngineFetch.HeaderValidationError(origin, entry.Key, entry.Value, ref hostSeen) {
                    let name = JsonEncodedText.Encode(redaction.RedactLogText(entry.Key)).ToString()
                    throw ProviderHttpConfigurationException("Invalid headers[\"$name\"]: $error")
                }
                configured[i] = FetchHeader(entry.Key, entry.Value)
            }
            var credential FetchHeader? = nil
            if token != nil { credential = FetchHeader("Authorization", "Bearer " + token) }
            else if apiKey != nil {
                credential = if type == "anthropic" { FetchHeader("x-api-key", apiKey) }
                             else { FetchHeader("Authorization", "Bearer " + apiKey) }
            }
            if let current = credential {
                if let error = EngineFetch.HeaderValidationError(origin, current.Name, current.Value, ref hostSeen) {
                    let field = if token != nil { "bearerToken" } else { "apiKey" }
                    throw ProviderHttpConfigurationException("Invalid $field: $error")
                }
                for header in configured {
                    if string.Equals(header.Name, current.Name, StringComparison.OrdinalIgnoreCase) {
                        warn("Provider headers duplicate credential header \"${current.Name}\"; the credential takes precedence.")
                        break
                    }
                }
            }
            return ProviderConfiguration(config, binding, baseUrl,
                origin, configured, credential, registration, modelFamily, flags)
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
