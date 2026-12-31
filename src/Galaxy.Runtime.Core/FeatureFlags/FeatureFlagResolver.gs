package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Text.Json

internal sealed class ProviderGates {
    internal let GitHubCopilot bool
    internal let ClaudeAgent bool

    internal init(githubCopilot bool, claudeAgent bool) {
        GitHubCopilot = githubCopilot
        ClaudeAgent = claudeAgent
    }
}

internal sealed class FeatureFlagSnapshot {
    internal let Values ImmutableDictionary[string, bool]
    internal let Revision int64

    internal init(values ImmutableDictionary[string, bool], revision int64 = 0) {
        Values = values
        Revision = revision
    }

    internal func IsEnabled(nameOrAlias string) bool {
        let flag = FeatureFlagCatalog.Find(nameOrAlias)
        return flag != nil && Values.TryGetValue(flag.Name, out let enabled) && enabled
    }
}

internal shared class FeatureFlagResolver {
    private const GitHub string = "GITHUB_COPILOT_PROVIDER"
    private const Claude string = "CLAUDE_AGENT_PROVIDER"

    internal func CombineSettings(settings SettingsSnapshot, overlay IReadOnlyDictionary[string, bool]?) IReadOnlyDictionary[string, bool] {
        let flags = ImmutableDictionary.CreateBuilder[string, bool](StringComparer.Ordinal)
        let memory = Nested(settings.Get("memory"), "enabled")
        if IsBoolean(memory) { flags["galaxy-feature-agentic-memory-disabled"] = !memory.GetBoolean() }
        let search = settings.Get("toolSearch") ?? default(JsonElement)
        if IsBoolean(search) {
            flags["TOOL_SEARCH"] = search.GetBoolean()
            flags["TOOL_SEARCH_DISABLED"] = !search.GetBoolean()
        }
        let context = settings.Get("contextManagementTools") ?? default(JsonElement)
        if IsBoolean(context) { flags["CONTEXT_MANAGEMENT_TOOLS"] = context.GetBoolean() }
        let subagents = Nested(settings.Get("subagents"), "contextManagementTools")
        if IsBoolean(subagents) { flags["CONTEXT_MANAGEMENT_TOOLS_SUBAGENTS"] = subagents.GetBoolean() }
        let enabled = settings.Get("enabledFeatureFlags")
        if enabled?.ValueKind == JsonValueKind.Object {
            Apply(flags, ReadSettingsFlags(enabled.Value), true)
        }
        Apply(flags, overlay, true)
        return flags.ToImmutable()
    }

    internal func NormalizeSettingsFlags(layer JsonElement) JsonElement {
        let canonical = ImmutableDictionary.CreateBuilder[string, bool](StringComparer.Ordinal)
        Apply(canonical, ReadSettingsFlags(layer), true)
        let entries = SortedDictionary[string, JsonElement](StringComparer.Ordinal)
        let disabled = JsonElement.Parse("false")
        for flag in canonical { entries.Add(flag.Key, if flag.Value { SettingsMerge.True } else { disabled }) }
        return SettingsInput.EncodeObject(entries)
    }

    private func ReadSettingsFlags(layer JsonElement) IReadOnlyDictionary[string, bool] {
        let entries = Dictionary[string, bool](StringComparer.Ordinal)
        for entry in layer.EnumerateObject() {
            if IsBoolean(entry.Value) { entries[PersistenceJson.DecodeName(entry)] = entry.Value.GetBoolean() }
        }
        return entries
    }

    private func IsBoolean(value JsonElement) bool ->
        value.ValueKind is JsonValueKind.True or JsonValueKind.False

    private func Nested(value JsonElement?, key string) JsonElement ->
        if value != nil && PersistenceJson.TryGetMember(value.Value, key, out let field) { field } else { default(JsonElement) }

    internal func ResolveProviderGates(settings IReadOnlyDictionary[string, bool]?) ProviderGates {
        let values = Defaults(false)
        Apply(values, settings, true)
        return ProviderGates(values[GitHub], values[Claude])
    }

    internal func ResolveSession(gates ProviderGates, isExperimentalMode bool,
                                 hostBase IReadOnlyDictionary[string, bool]?,
                                 settings IReadOnlyDictionary[string, bool]?,
                                 overrides IReadOnlyDictionary[string, bool]?) SessionFeatureFlags {
        let values = if hostBase == nil { Defaults(isExperimentalMode) }
                     else { ImmutableDictionary.CreateBuilder[string, bool](StringComparer.Ordinal) }
        Apply(values, hostBase, false)
        Apply(values, settings, false)
        values[GitHub] = gates.GitHubCopilot
        values[Claude] = gates.ClaudeAgent
        return SessionFeatureFlags(values.ToImmutable(), overrides)
    }

    internal func ReadOverrides(args JsonElement, field string) IReadOnlyDictionary[string, bool]? {
        if args.ValueKind != JsonValueKind.Object || !args.TryGetProperty(field, out let raw) { return nil }
        if raw.ValueKind != JsonValueKind.Object { throw InvalidMap(field) }
        let values = Dictionary[string, bool](StringComparer.Ordinal)
        for entry in raw.EnumerateObject() {
            if !IsBoolean(entry.Value) { throw InvalidMap(field) }
            values[entry.Name] = entry.Value.GetBoolean()
        }
        return values
    }

    private func InvalidMap(field string) StructuredRequestException ->
        StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams, "$field must be an object with boolean values.", nil))

    private func Defaults(experimental bool) ImmutableDictionary[string, bool].Builder {
        let values = ImmutableDictionary.CreateBuilder[string, bool](StringComparer.Ordinal)
        for flag in FeatureFlagCatalog.Entries {
            values.Add(flag.Name, flag.Availability == FeatureFlagAvailability.On ||
                       (experimental && flag.Availability == FeatureFlagAvailability.Experimental))
        }
        return values
    }

    internal func Apply(values ImmutableDictionary[string, bool].Builder,
                        layer IReadOnlyDictionary[string, bool]?, includeGates bool) {
        if layer == nil {
            return
        }
        // A canonical entry beats an alias in the same layer; later layers always win.
        let canonical = HashSet[string](StringComparer.Ordinal)
        for pair in layer {
            let flag = FeatureFlagCatalog.Find(pair.Key)
            if flag == nil || (!includeGates && (flag.Name == GitHub || flag.Name == Claude)) {
                continue
            }
            if string.Equals(pair.Key, flag.Name, StringComparison.OrdinalIgnoreCase) {
                values[flag.Name] = pair.Value
                let _ = canonical.Add(flag.Name)
            } else if !canonical.Contains(flag.Name) {
                values[flag.Name] = pair.Value
            }
        }
    }
}
