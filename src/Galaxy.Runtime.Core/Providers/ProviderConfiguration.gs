package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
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

internal data class LiveProviderOptions(ModelCapabilities JsonElement, EnableCitations bool?, ContextTier string?)

internal sealed class ProviderConfiguration : IDisposable {
    internal let Binding ProviderBinding
    internal prop Type string -> Binding.Type
    internal prop WireApi string -> Binding.WireApi
    internal let BaseUrl string
    internal let Origin ProviderOrigin
    internal let ServerKind string?
    internal let ModelProvider string
    internal let ProviderName string?
    internal let DeclaredModelId string?
    private let wireModel string?
    private let origin Uri
    internal let HostedVendor CatalogVendor
    internal let ApiKeyCommand string?
    internal prop HasCredential bool -> credential != nil || !string.IsNullOrWhiteSpace(ApiKeyCommand)
    private let commandAccount string = Guid.NewGuid().ToString("N")
    private let commandGate object = Object()
    private var commandSecrets RuntimeSecrets?
    private var credentialGeneration int64
    private let configuredHeaders []ProviderCredential
    private let credential ProviderCredential?
    private let credentialHeader string
    private let registration CredentialRegistration
    internal prop Redaction RedactionFilter -> registration.Filter
    private let modelFamily string?
    private let modelCapabilities JsonElement
    private let catalogLimits ModelCatalogLimits
    private let policyFlags SessionFeatureFlags?
    private let warnRequest Action[string]
    private var disposed int32

    private init(config ProviderConfig, binding ProviderBinding, baseUrl string, origin Uri,
                 configuredHeaders []ProviderCredential, credential ProviderCredential?, credentialHeader string,
                 registration CredentialRegistration, warnRequest Action[string],
                 modelFamily string?, policyFlags SessionFeatureFlags?, configuredLimits ModelCatalogLimits) {
        Binding = binding
        BaseUrl = baseUrl
        ServerKind = config.ServerKind?.Value
        Origin = ProviderOrigin.Classify(binding.Kind, origin, ServerKind)
        HostedVendor = ModelCatalogRules.HostedVendor(binding.Type, origin)
        ProviderName = config.ProviderName
        ModelProvider = config.ModelProvider?.Value ?? (switch binding.Type {
            case ProviderType.OpenAi: if Origin.Class == ProviderOriginClass.Remote { "openai" } else { switch ServerKind {
                case "ollama": "ollama"
                case "llama-server": "llama_cpp"
                default: "other"
            } }
            case ProviderType.Azure: "azure_openai"
            case ProviderType.AnthropicBedrock: "aws_bedrock"
            case ProviderType.GoogleVertex or ProviderType.AnthropicVertex: "google_vertex"
            case ProviderType.GitHubCopilot: "github_copilot"
            case ProviderType.ClaudeAgent: "claude_agent"
            case ProviderType.LocalModel: "llama_cpp"
            default: binding.Type
        })
        DeclaredModelId = config.ModelId
        wireModel = config.WireModel
        this.origin = origin
        this.credential = credential
        ApiKeyCommand = if NonEmpty(config.BearerToken) == nil { config.ApiKeyCommand } else { nil }
        this.credentialHeader = credentialHeader
        this.configuredHeaders = configuredHeaders
        this.registration = registration
        this.modelFamily = modelFamily
        modelCapabilities = if config.ModelCapabilities.ValueKind == JsonValueKind.Undefined {
            default(JsonElement)
        } else { config.ModelCapabilities.Clone() }
        catalogLimits = configuredLimits
        this.policyFlags = policyFlags
        this.warnRequest = warnRequest
    }

    internal func PlanModel(providerId string, selectionId string, behaviorId string, sessionModelId string) ModelIdentity ->
        ModelIdentity(selectionId, behaviorId, ProviderPlanning.WireModel(sessionModelId, DeclaredModelId, wireModel),
            ProviderKey(providerId, Binding.Kind))

    internal func MatchDeclaredModel(selectionId string, catalog ModelCatalog) string? {
        let declared = if string.IsNullOrWhiteSpace(DeclaredModelId) { nil } else { DeclaredModelId }
        let wire = if string.IsNullOrWhiteSpace(wireModel) { nil } else { wireModel }
        if (declared != nil && catalog.MatchesCatalogModel(selectionId, declared, Type)) ||
            (wire != nil && catalog.MatchesCatalogModel(selectionId, wire, Type)) {
            return declared ?? wire
        }
        return nil
    }

    internal func IsSubagentOnlySelection(selectionId string, catalog ModelCatalog) bool {
        let behaviorId = ConfiguredSelectionBehaviorId(selectionId, catalog) ?? catalog.ProviderBehaviorId(selectionId, Type)
        return catalog.IsSubagentOnly(selectionId, behaviorId, Type)
    }

    private func ConfiguredSelectionBehaviorId(selectionId string, catalog ModelCatalog) string? {
        if DeclaredModelId == nil { return nil }
        let behaviorId = catalog.ConfiguredBehaviorId(selectionId, DeclaredModelId, Type)
        if selectionId == DeclaredModelId || selectionId == wireModel { return behaviorId }
        let selected = catalog.FindIdentityRow(selectionId, Type)
        if selected == nil { return nil }
        let (configured, _) = catalog.FindBehaviorMatch(behaviorId, Type, allowNearestVersion: false)
        let wire = if wireModel == nil { nil } else { catalog.FindIdentityRow(wireModel, Type) }
        return if selected.Id == configured?.Id || selected.Id == wire?.Id { behaviorId } else { nil }
    }

    internal func CatalogModel(providerId string, nativeId string, ordering int32, named bool,
                               catalog ModelCatalog, admission NetworkAdmission?) CataloguedProviderModel {
        let selectionId = if named { providerId + "/" + nativeId } else { nativeId }
        let behaviorId = catalog.ConfiguredBehaviorId(nativeId, DeclaredModelId, Type)
        let identity = PlanModel(providerId, selectionId, behaviorId, nativeId)
        return ModelCatalogSynthesis.Create(identity, nativeId, providerId, ordering, Type, HostedVendor, Origin,
            subagentOnly: IsSubagentOnlySelection(nativeId, catalog),
            configuredLimits: catalogLimits, declaredCapabilities: modelCapabilities, modelFamily: modelFamily, sourceCatalog: catalog,
            unavailableReason: if admission?.RefusedHost(origin) != nil { "offline" } else { nil })
    }

    internal func CatalogNamedModel(key ProviderKey, row NamedModelRow, ordering int32, catalog ModelCatalog,
                                    admission NetworkAdmission?) CataloguedProviderModel {
        let identity = ModelIdentity.Resolve(key.Id, row.Id, row.ModelId, row.WireModel) with { Provider = key }
        return ModelCatalogSynthesis.Create(identity, row.Id, key.Id, ordering, Type, HostedVendor, Origin,
            subagentOnly: catalog.IsSubagentOnly(row.Id, row.ModelId, Type), name: row.Name,
            namedLimits: row.Limits, declaredCapabilities: row.Capabilities, tier: row.Tier,
            prices: row.Prices, metadata: row.Metadata, modelFamily: modelFamily, sourceCatalog: catalog,
            unavailableReason: if admission?.RefusedHost(origin) != nil { "offline" } else { nil },
            contextProfile: row.ContextProfile, systemMessage: row.SystemMessage)
    }

    internal func ResolvePolicy(behaviorId string, toolConfigOverrides ImmutableDictionary[string, JsonElement]?,
                                row NamedModelRow? = nil, flags FeatureFlagSnapshot? = nil,
                                capabilities JsonElement = default(JsonElement)) ResolvedModelPolicy ->
        ModelPolicyCatalog.BuiltIn.Resolve(behaviorId, Type, HostedVendor, modelFamily, flags: flags ?? policyFlags?.Snapshot(),
            toolConfigOverrides: toolConfigOverrides, declaredCapabilities: if capabilities.ValueKind == JsonValueKind.Undefined {
                row?.Capabilities ?? modelCapabilities
            } else { capabilities },
            localOrigin: Origin.Class == ProviderOriginClass.Local)

    internal func EffectiveCapabilities(row NamedModelRow?, overrides JsonElement) JsonElement {
        let declared = row?.Capabilities ?? modelCapabilities
        if overrides.ValueKind != JsonValueKind.Object { return declared }
        return OverlayCapabilities(declared, overrides)
    }

    private func OverlayCapabilities(declared JsonElement, updates JsonElement) JsonElement {
        let fields = if declared.ValueKind == JsonValueKind.Object { PersistenceJson.CopyObject(declared) }
                     else { OrderedDictionary[string, JsonElement](StringComparer.Ordinal) }
        for field in PersistenceJson.CopyObject(updates) {
            fields[field.Key] = if field.Value.ValueKind == JsonValueKind.Object &&
                fields.TryGetValue(field.Key, out let previous) && previous.ValueKind == JsonValueKind.Object {
                OverlayCapabilities(previous, field.Value)
            } else { field.Value }
        }
        return SettingsInput.EncodeObject(fields)
    }

    internal func ConfiguredOutputLimit(row NamedModelRow?) int64? ->
        if row != nil { row.Limits.MaxOutputTokens } else { catalogLimits.MaxOutputTokens }

    internal func ConfiguredPromptLimit(row NamedModelRow?) int64? ->
        if row != nil { row.Limits.MaxPromptTokens } else { catalogLimits.MaxPromptTokens }

    internal func HistoryOptions(wire string, model ModelIdentity, policy ResolvedModelPolicy,
                                 sourceProviderType Func[string, string?], row NamedModelRow? = nil,
                                 capabilities JsonElement = default(JsonElement), citations bool? = nil) HistoryPreparationOptions {
        let declared = if capabilities.ValueKind == JsonValueKind.Undefined { row?.Capabilities ?? modelCapabilities }
                       else { capabilities }
        let declaration = ReasoningPolicy.Capability(declared, "vision")
        let vision = switch declaration.ValueKind {
            case JsonValueKind.True: true
            case JsonValueKind.False: false
            default: CatalogSupportsVision(model.BehaviorId)
        }
        let maxImages = row?.Limits.Vision?.MaxPromptImages ??
            ModelCatalogEntryReader.ReadCapabilities(declared,
                AdaptiveThinking.Unsupported)?.Limits?.Vision?.MaxPromptImages ??
            (if Type is (ProviderType.Google or ProviderType.GoogleVertex) { 3600L } else { 50L })
        return HistoryPreparationOptions(wire, Type, model.WireModel, vision,
            policy.Capabilities.CustomTools && wire is (ClientKind.Chat or ClientKind.Responses or ClientKind.WebSocketResponses),
            policy.Capabilities.ToolCallIds, sourceProviderType, MaxPromptImages: maxImages, EnableCitations: citations)
    }

    private func CatalogSupportsVision(behaviorId string) bool {
        let (row, _) = ModelCatalog.BuiltIn.FindBehaviorMatch(behaviorId, Type)
        if row == nil { return false }
        let supports = ModelPolicyCatalog.BuiltIn.Build(row.Id).Supports
        return supports.TryGetValue("vision", out let value) && value.ValueKind == JsonValueKind.True
    }

    internal func RequireRequestOrigin(target Uri) {
        ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
        if !target.IsAbsoluteUri || !EngineFetch.SameOrigin(origin, target) {
            throw ProviderHttpConfigurationException("Provider request must use the configured baseUrl origin.")
        }
    }

    internal func RegisterRequestCredentials(headers IEnumerable[FetchHeader]) IDisposable ->
        registration.RegisterRequest(headers)

    internal func AcceptCommandKey(target Uri, value string, secrets RuntimeSecrets) AcquiredProviderCredential {
        RequireRequestOrigin(target)
        let dispatcher = ProviderDispatcher.Require(Binding, ProviderPlanning.Route(Binding).ClientKind)
        let header = dispatcher.Credential(value, nil)!!
        var hostSeen = false
        if EngineFetch.HeaderValidationError(target, header.Name, header.Value, ref hostSeen) != nil {
            throw ProviderCredentialCommand.Failure()
        }
        lock commandGate {
            ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
            if commandSecrets != nil && !Object.ReferenceEquals(commandSecrets, secrets) {
                throw ProviderCredentialCommand.Failure()
            }
            let lease = secrets.RegisterAcquiredKey(commandAccount, value)
            commandSecrets = secrets
            credentialGeneration += 1L
            return AcquiredProviderCredential(header, credentialGeneration, lease)
        }
    }

    internal func BuildHeaders(target Uri, extras IEnumerable[FetchHeader], defaults IEnumerable[FetchHeader]? = nil,
                               wire IEnumerable[FetchHeader]? = nil, requestId string? = nil,
                               messagesWire bool = false, interactionType string? = nil) []FetchHeader {
        RequireRequestOrigin(target)
        let headers = Dictionary[string, FetchHeader](StringComparer.OrdinalIgnoreCase)
        if defaults != nil { ProviderHeaders.Apply(headers, defaults) }
        if let active = credential {
            let header = active.ForRequest()
            headers[header.Name] = header
        }
        if wire != nil { ProviderHeaders.Apply(headers, wire) }
        if requestId != nil { headers["X-Request-Id"] = FetchHeader("X-Request-Id", requestId) }
        for configured in configuredHeaders {
            let header = configured.ForRequest()
            if !(messagesWire && ProviderHeaders.MessagesOwned(header.Name)) && !ProviderHeaders.IsForbidden(header.Name) {
                headers[header.Name] = header
            }
        }
        for header in extras {
            if messagesWire && ProviderHeaders.MessagesOwned(header.Name) { continue }
            if let name = ProviderHeaders.RuntimeOwnedName(header.Name, credentialHeader) {
                warnRequest("Provider request header \"$name\" conflicts with a runtime-owned header and was dropped.")
            } else if !ProviderHeaders.IsForbidden(header.Name) { headers[header.Name] = header }
        }
        ProviderHeaders.ApplyInteractionType(headers, Type, interactionType)
        var hostSeen = false
        for header in headers.Values {
            if let error = EngineFetch.HeaderValidationError(target, header.Name, header.Value, ref hostSeen) {
                throw ProviderHttpConfigurationException(error)
            }
        }
        return headers.Values.ToArray()
    }

    public func Dispose() {
        lock commandGate {
            if Interlocked.Exchange(ref disposed, 1) != 0 { return }
            commandSecrets?.RemoveAcquiredKeys(commandAccount)
            commandSecrets = nil
        }
        registration.Dispose()
    }

    private sealed class CredentialRegistration(redaction RedactionFilter) : IDisposable {
        private let leases List[IDisposable] = List[IDisposable]()
        internal let Filter RedactionFilter = redaction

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

        internal func RegisterRequest(headers IEnumerable[FetchHeader]) IDisposable {
            let request = CredentialRegistration(redaction)
            try {
                for header in headers { request.RegisterHeader(header.Name, header.Value) }
                return request
            } catch (Exception) {
                request.Dispose()
                rethrow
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

        internal func Decode(raw JsonElement) ProviderConfig {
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
                               warnRequest Action[string]? = nil, modelFamily string? = nil,
                               flags SessionFeatureFlags? = nil, singleProvider bool = false) ProviderConfiguration {
            let apiKey = NonEmpty(config.ApiKey)
            let token = NonEmpty(config.BearerToken)
            let headers = config.Headers?.ToArray() ?? Array.Empty[KeyValuePair[string, string]]()
            let registration = CredentialRegistration(redaction)
            try {
                registration.Register(apiKey)
                registration.Register(token)
                for entry in headers { registration.RegisterHeader(entry.Key, entry.Value) }
                return ValidateCore(config, redaction, warn, apiKey, token, headers, registration, warnRequest ?? warn,
                    modelFamily, flags, singleProvider)
            } catch (Exception) {
                registration.Dispose()
                rethrow
            }
        }

        private func ValidateCore(config ProviderConfig, redaction RedactionFilter, warn Action[string],
                                  apiKey string?, token string?, headers []KeyValuePair[string, string],
                                  registration CredentialRegistration, warnRequest Action[string], modelFamily string?,
                                  flags SessionFeatureFlags?, singleProvider bool) ProviderConfiguration {
            let type = config.Type?.Value ?? "openai"
            if (singleProvider && type == "local_model") ||
                type is not ("openai" or "azure" or "anthropic" or "google" or "google-vertex" or
                            "openrouter" or "anthropic-bedrock" or "anthropic-vertex" or "local_model") {
                let safeType = redaction.RedactLogText(type)
                throw ProviderHttpConfigurationException(InterfaceStrings.Format("SX-018", []StringSlot{StringSlot("type", safeType)}))
            }
            let binding = ProviderPlanning.Bind(type, config.WireApi?.Value, config.Transport?.Value, warn)
            if type != "azure" && config.Azure?.ApiVersion != nil { warn("azure.apiVersion is ignored unless type is \"azure\".") }

            ValidateLimit(config.MaxPromptTokens, "maxPromptTokens")
            ValidateLimit(config.MaxContextWindowTokens, "maxContextWindowTokens")
            ValidateLimit(config.MaxOutputTokens, "maxOutputTokens")
            ValidateLimit(config.MaxConcurrentRequests, "maxConcurrentRequests")
            let declaredOutput = ModelCatalogEntryReader.ReadConfiguredOutputLimit(config.ModelCapabilities)
            let configuredLimits = ModelCatalogLimits(config.MaxContextWindowTokens, config.MaxPromptTokens,
                config.MaxOutputTokens ?? declaredOutput,
                LongContextPromptTokens: ModelCatalogEntryReader.ReadConfiguredLongContextLimit(config.ModelCapabilities))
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
                if binding.Kind != ProviderKind.LocalModel && !ProviderPlanning.IgnoresWireApi(binding.Kind) &&
                    binding.WireApi == "completions" &&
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

            let baseUrl = NormalizeBaseUrl(config.BaseUrl ??
                throw ProviderHttpConfigurationException("baseUrl is required for provider type \"$type\"."))
            let origin = Uri(baseUrl)
            let dispatch = ProviderDispatcher.Require(binding, ProviderPlanning.Route(binding).ClientKind)
            let credential = dispatch.Credential(if config.ApiKeyCommand == nil { apiKey } else { nil }, token)
            let credentialHeader = credential?.Name ?? dispatch.ApiKeyHeader
            let configured = List[ProviderCredential]()
            let conflicts = HashSet[string](StringComparer.Ordinal)
            var hostSeen = false
            for entry in headers {
                if let name = ProviderHeaders.RuntimeOwnedName(entry.Key, credentialHeader) {
                    if conflicts.Add(name) { warn("Provider headers conflict with runtime-owned header \"$name\"; configured value ignored.") }
                    continue
                }
                if let error = EngineFetch.HeaderValidationError(origin, entry.Key, entry.Value, ref hostSeen) {
                    let name = JsonEncodedText.Encode(redaction.RedactLogText(entry.Key)).ToString()
                    throw ProviderHttpConfigurationException("Invalid headers[\"$name\"]: $error")
                }
                configured.Add(ProviderCredential(FetchHeader(entry.Key, entry.Value)))
            }
            if let current = credential {
                if let error = EngineFetch.HeaderValidationError(origin, current.Name, current.Value, ref hostSeen) {
                    let field = if token != nil { "bearerToken" } else { "apiKey" }
                    throw ProviderHttpConfigurationException("Invalid $field: $error")
                }
            }
            return ProviderConfiguration(config, binding, baseUrl,
                origin, configured.ToArray(), if credential == nil { nil } else { ProviderCredential(credential) },
                credentialHeader, registration, warnRequest, modelFamily, flags, configuredLimits)
        }

        private func NormalizeBaseUrl(value string) string {
            if !Uri.TryCreate(value, UriKind.Absolute, out let uri) || uri.Scheme is not ("http" or "https") ||
                uri.Host.Length == 0 || uri.UserInfo.Length != 0 {
                throw ProviderHttpConfigurationException("baseUrl must be an absolute http or https URL with a host and without user information.")
            }
            if uri.HostNameType == UriHostNameType.IPv6 && uri.DnsSafeHost.Contains('%') {
                throw ProviderHttpConfigurationException("baseUrl does not support IPv6 scope IDs.")
            }
            if uri.Fragment.Length != 0 {
                throw ProviderHttpConfigurationException("baseUrl does not support fragments.")
            }
            return uri.GetLeftPart(UriPartial.Path).TrimEnd('/') + uri.Query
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
