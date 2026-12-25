package Galaxy.Runtime.Core.Providers

import Galaxy.Base.IO
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Text.Json
import System.Text.Json.Nodes

internal data class NamedModelRow(Id string, ModelId string, WireModel string, Name string?,
    Limits ModelCatalogLimits, Capabilities JsonElement, Tier string?, ContextProfile string?,
    Prices ModelCatalogPrices?, SystemMessage JsonElement, Metadata JsonElement)

internal shared class NamedProviderRows {
    private let emptyArray JsonElement = JsonElement.Parse("[]")
    private let deferredProviderFields []string = []string{
        "apiKeyCommand", "credentialStore", "auth", "routing", "localModel", "githubHost", "copilotIntegrationId", "claudeAgent"
    }

    internal func Build(sources IReadOnlyList[string], options JsonElement?, catalog ModelCatalog,
                        admission NetworkAdmission?, validate Func[ProviderConfig, ProviderConfiguration],
                        warn Action[string], gates ProviderGates) ProviderRegistry {
        let providers = Dictionary[string, JsonElement](StringComparer.Ordinal)
        let providerOrder = List[string]()
        let modelRows = List[(string, JsonElement)]()
        let selections = HashSet[string](StringComparer.Ordinal)
        try {
            if let session = options { Merge(session, false, providers, providerOrder, modelRows, selections) }
            for root in sources {
                if let document = ReadFile(root) {
                    Merge(document, true, providers, providerOrder, modelRows, selections)
                }
            }
            let skipped = HashSet[string](StringComparer.Ordinal)
            for name in providerOrder {
                let type = OptionalText(providers[name], "type")
                if type is ProviderType.GitHubCopilot or ProviderType.ClaudeAgent {
                    skipped.Add(name)
                    ReportSkipped(name, type, gates, warn)
                }
            }
            let models = Dictionary[string, ImmutableArray[NamedModelRow].Builder](StringComparer.Ordinal)
            for (provider, row) in modelRows {
                if skipped.Contains(provider) { continue }
                if !providers.ContainsKey(provider) {
                    throw ProviderHttpConfigurationException("A model row references an unknown provider.")
                }
                if !models.TryGetValue(provider, out var list) {
                    list = ImmutableArray.CreateBuilder[NamedModelRow]()
                    models.Add(provider, list)
                }
                list.Add(ReadModel(row))
            }
            let instances = List[ProviderInstance]()
            try {
                for name in providerOrder {
                    if skipped.Contains(name) { continue }
                    let config = validate(DecodeProvider(providers[name]))
                    let rows = if models.TryGetValue(name, out let list) { list.ToImmutable() }
                               else { ImmutableArray[NamedModelRow].Empty }
                    instances.Add(ProviderInstance(name, config, rows: rows))
                }
                return ProviderRegistry(instances, admission, catalog)
            } catch (Exception) {
                for instance in instances { instance.Configuration.Dispose() }
                rethrow
            }
        } catch (error ProviderHttpConfigurationException) {
            throw SessionProviderOptions.Invalid(error.Message)
        } catch (JsonException) {
            throw SessionProviderOptions.Invalid("Invalid JSON in the provider registry.")
        } catch (InvalidOperationException) {
            throw SessionProviderOptions.Invalid("Invalid field in the provider registry.")
        }
    }

    private func ReadFile(root string) JsonElement? {
        try {
            let file = AtomicFileRead.Capture(AdvisoryFileLock.Resolve(Path.Combine(root, "providers.json")),
                Limits.MaxContentLengthBodyBytes)
            if file == nil { return nil }
            for b in file.Bytes.Span {
                if b is not (9 or 10 or 13 or 32) {
                    return JsonElement.Parse(file.Bytes.Span, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
                }
            }
            return nil
        } catch (error Exception) when (error is IOException or UnauthorizedAccessException) {
            throw ProviderHttpConfigurationException("Could not read providers.json from a named config source.")
        }
    }

    private func Merge(source JsonElement, file bool, providers Dictionary[string, JsonElement],
                       providerOrder List[string], models List[(string, JsonElement)], selections HashSet[string]) {
        if source.ValueKind != JsonValueKind.Object {
            throw ProviderHttpConfigurationException("A provider registry source must be an object.")
        }
        let localNames = HashSet[string](StringComparer.Ordinal)
        for row in ArrayField(source, "providers") {
            let name = RequiredText(row, "name")
            if name.Contains('/') { throw ProviderHttpConfigurationException("A provider name must not contain '/'.") }
            if file && !localNames.Add(name) {
                throw ProviderHttpConfigurationException("Duplicate provider name in providers.json.")
            }
            if providers.TryAdd(name, row) { providerOrder.Add(name) }
        }
        let localSelections = HashSet[string](StringComparer.Ordinal)
        for row in ArrayField(source, "models") {
            let provider = RequiredText(row, "provider")
            let id = provider + "/" + RequiredText(row, "id")
            if file && !localSelections.Add(id) {
                throw ProviderHttpConfigurationException("Duplicate model selection id in providers.json.")
            }
            if selections.Add(id) { models.Add((provider, row)) }
        }
        if file { let _ = ArrayField(source, "decisionProviders") }
    }

    private func DecodeProvider(row JsonElement) ProviderConfig {
        // Keep deferred fields inert; the source document is never rewritten.
        var core = row
        for field in deferredProviderFields { core = SessionPreparation.WithoutMember(core, field) }
        if core.TryGetProperty("azure", out let azure) && azure.ValueKind == JsonValueKind.Object &&
            azure.TryGetProperty("managedIdentity", out _) {
            let node = JsonNode.Parse(core.GetRawText())!!.AsObject()
            node["azure"] = JsonNode.Parse(SessionPreparation.WithoutMember(azure, "managedIdentity").GetRawText())
            core = JsonElement.Parse(node.ToJsonString())
        }
        return ProviderConfiguration.Decode(core)
    }

    private func ReadModel(row JsonElement) NamedModelRow {
        let id = RequiredText(row, "id")
        let capabilities = ObjectField(row, "capabilities")
        let tier = OptionalText(row, "tier")
        if tier is not (nil or ModelTier.Small or ModelTier.Standard or ModelTier.Frontier) {
            throw ProviderHttpConfigurationException("Invalid model tier.")
        }
        let profile = OptionalText(row, "contextProfile")
        if profile is not (nil or "full" or "lean") {
            throw ProviderHttpConfigurationException("Invalid model contextProfile.")
        }
        let prices = ObjectField(row, "prices")
        let nested = ModelCatalogEntryReader.ReadConfiguredLimits(capabilities)
        let limits = nested with {
            MaxContextWindowTokens = ModelCatalogEntryReader.ReadConfiguredCount(row, "maxContextWindowTokens") ?? nested.MaxContextWindowTokens,
            MaxPromptTokens = ModelCatalogEntryReader.ReadConfiguredCount(row, "maxPromptTokens") ?? nested.MaxPromptTokens,
            MaxOutputTokens = ModelCatalogEntryReader.ReadConfiguredCount(row, "maxOutputTokens") ?? nested.MaxOutputTokens
        }
        return NamedModelRow(id, OptionalText(row, "modelId") ?? id, OptionalText(row, "wireModel") ?? id,
            OptionalText(row, "name"), limits, capabilities, tier, profile,
            if prices.ValueKind == JsonValueKind.Undefined { nil } else { ModelCatalogEntryReader.ReadConfiguredPrices(prices) },
            ObjectField(row, "systemMessage"), ObjectField(row, "metadata"))
    }

    private func ReportSkipped(name string, type string, gates ProviderGates, warn Action[string]) {
        let copilot = type == ProviderType.GitHubCopilot
        let enabled = if copilot { gates.GitHubCopilot } else { gates.ClaudeAgent }
        if enabled {
            warn("Skipped provider \"$name\": the $type provider type is not available in this build.")
            return
        }
        warn(InterfaceStrings.Format(if copilot { StringKeys.S06_024 } else { StringKeys.S06_062 },
            []StringSlot{StringSlot("name value", name)}))
    }

    private func ArrayField(row JsonElement, name string) JsonElement.ArrayEnumerator {
        if !row.TryGetProperty(name, out let value) { return emptyArray.EnumerateArray() }
        if value.ValueKind != JsonValueKind.Array {
            throw ProviderHttpConfigurationException("$name must be an array.")
        }
        return value.EnumerateArray()
    }

    private func ObjectField(row JsonElement, name string) JsonElement {
        if !row.TryGetProperty(name, out let value) { return default(JsonElement) }
        if value.ValueKind != JsonValueKind.Object {
            throw ProviderHttpConfigurationException("Model $name must be an object.")
        }
        return value.Clone()
    }

    private func RequiredText(row JsonElement, name string) string ->
        OptionalText(row, name) ?? throw ProviderHttpConfigurationException("A provider or model row requires $name.")

    private func OptionalText(row JsonElement, name string) string? {
        if row.ValueKind != JsonValueKind.Object {
            throw ProviderHttpConfigurationException("A provider or model row must be an object.")
        }
        if !row.TryGetProperty(name, out let value) { return nil }
        if value.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(value.GetString()) {
            throw ProviderHttpConfigurationException("Provider registry field $name must be a nonempty string.")
        }
        return value.GetString()
    }
}
