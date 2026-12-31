package Galaxy.Base.Configuration

import Galaxy.Base.IO
import System
import System.Collections.Generic
import System.IO
import System.Text.Json

internal sealed class SettingsResolution(user SettingsSnapshot, machine JsonElement?, launch LaunchConfiguration,
                                        normalizeFlags Func[JsonElement, JsonElement]) {
    private let baseline SettingsSnapshot = ReadPolicy(machine, "machine")

    internal prop NamedExperimental bool -> user.Get("experimental")?.ValueKind == JsonValueKind.True

    internal prop NamedModel string? {
        get {
            guard let model = user.Get("model") else { return nil }
            return if model.ValueKind == JsonValueKind.String { PersistenceJson.DecodeString(model) } else { nil }
        }
    }

    internal func Resolve(repository RepositorySettings? = nil, options JsonElement? = nil,
                          clientManaged JsonElement? = nil, enforceManagedModelDefaults bool = false) SettingsSnapshot {
        let client = ReadPolicy(clientManaged, "client")
        let problems = List[ConfigurationProblem](baseline.Problems)
        problems.AddRange(client.Problems)
        problems.AddRange(user.Problems)
        let managed = OrderedDictionary[string, JsonElement](client.LayerValues, StringComparer.Ordinal)
        if managed.TryGetValue("enabledFeatureFlags", out let flags) {
            managed["enabledFeatureFlags"] = normalizeFlags(flags)
        }
        ApplyLayer(managed, baseline, SettingsMergeKind.ClientPolicy, normalizeFlags)
        if baseline.Values.ContainsKey("model") {
            for key in []string{"effortLevel", "contextTier"} {
                if !baseline.Values.ContainsKey(key) { let _ = managed.Remove(key) }
            }
        }

        let defaults = SettingsProjection("", SettingsRegistry.Product, "default", includeDefaults: true).Read(nil)
        let values = OrderedDictionary[string, JsonElement](defaults.Values, StringComparer.Ordinal)
        values["respectGitignore"] = SettingsMerge.True
        values["includeCoAuthoredBy"] = SettingsMerge.True
        for entry in managed {
            if !(entry.Key is "contextTier" or "effortLevel") {
                SettingsMerge.Add(values, entry.Key, entry.Value, SettingsMergeKind.Overlay)
            }
        }
        SettingsMerge.Apply(values, user.LayerValues, SettingsMergeKind.UnmanagedOverlay)
        let repo = repository?.Settings
        if repo != nil {
            problems.AddRange(repo.Problems)
            SettingsMerge.Apply(values, repo.Values, SettingsMergeKind.RepositoryFold)
        }
        ApplyControls(values, managed)

        if let level = launch.ExplicitLogLevel {
            values["logLevel"] = JsonElement.Parse(switch level {
                case RuntimeLogLevel.Warn: "\"warning\""
                case RuntimeLogLevel.Trace: "\"all\""
                default: "\"" + level.ToString().ToLowerInvariant() + "\""
            })
        }
        let explicit = if options != nil { SettingsProjection("", SettingsRegistry.Product, "option").ReadObject(options.Value) } else { nil }
        if explicit != nil {
            problems.AddRange(explicit.Problems)
            ApplyLayer(values, explicit, SettingsMergeKind.UnmanagedOverlay, normalizeFlags)
            ApplyControls(values, managed)
        }
        if managed.TryGetValue("model", out let model) && model.ValueKind == JsonValueKind.String {
            if enforceManagedModelDefaults { values["model"] = model }
            if enforceManagedModelDefaults ||
                !(user.Values.ContainsKey("model") || repo?.Values.ContainsKey("model") == true ||
                  explicit?.Values.ContainsKey("model") == true) {
                for key in []string{"effortLevel", "contextTier"} {
                    if managed.TryGetValue(key, out let setting) {
                        if enforceManagedModelDefaults || !values.ContainsKey(key) { values[key] = setting }
                    } else if enforceManagedModelDefaults { let _ = values.Remove(key) }
                }
            }
        }
        let _ = values.Remove("proxyMode")
        ApplyHeadersProviderDefaults(values)
        let family = launch.ModelFamily ?? user.ReadModelFamily()
        // Keep the configured tool settings separate from schema defaults: the spill threshold can also be model-dependent.
        let configuredTools = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
        ApplyTools(configuredTools, managed, SettingsMergeKind.Overlay)
        ApplyTools(configuredTools, user.LayerValues, SettingsMergeKind.UnmanagedOverlay)
        if repo != nil { ApplyTools(configuredTools, repo.LayerValues, SettingsMergeKind.RepositoryFold) }
        if explicit != nil { ApplyTools(configuredTools, explicit.LayerValues, SettingsMergeKind.UnmanagedOverlay) }
        return SettingsSnapshot(values, problems, family,
            if configuredTools.TryGetValue("tools", out let tools) { tools } else { default(JsonElement) })
    }

    shared {
        private func ApplyTools(target OrderedDictionary[string, JsonElement], layer IReadOnlyDictionary[string, JsonElement],
                                kind SettingsMergeKind) {
            if layer.TryGetValue("tools", out let tools) { SettingsMerge.Add(target, "tools", tools, kind) }
        }

        private func ApplyHeadersProviderDefaults(values OrderedDictionary[string, JsonElement]) {
            if !values.TryGetValue("telemetry", out let telemetry) || telemetry.ValueKind != JsonValueKind.Object ||
                !telemetry.TryGetProperty("headersProvider", out let provider) || provider.ValueKind != JsonValueKind.Object {
                return
            }
            let fields = PersistenceJson.CopyObject(provider)
            let definition = SettingsRegistry.Product.Root.Find("telemetry")!!.Find("headersProvider")!!
            for child in definition.Children.Values {
                if let value = child.Leaf?.DefaultValue {
                    if !fields.ContainsKey(child.Name) { fields.Add(child.Name, value) }
                }
            }
            let group = PersistenceJson.CopyObject(telemetry)
            group["headersProvider"] = SettingsInput.EncodeObject(fields)
            values["telemetry"] = SettingsInput.EncodeObject(group)
        }

        internal func ReadUsers(sources IReadOnlyList[string], normalizeFlags Func[JsonElement, JsonElement]) SettingsSnapshot {
            let values = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
            let problems = List[ConfigurationProblem]()
            let snapshots = List[SettingsSnapshot]()
            for root in sources {
                let path = Path.Combine(root, PersistenceLayout.UserSettings)
                try {
                    let bytes = AtomicFileRead.Capture(AdvisoryFileLock.Resolve(path))?.Bytes
                    snapshots.Add(SettingsProjection(path, SettingsRegistry.Product, ConfigurationSource.User).Read(bytes))
                } catch (e Exception) when (e is IOException or UnauthorizedAccessException) {
                    problems.Add(ConfigurationProblem(ConfigurationProblemCodes.UnreadableFile, ConfigurationSource.User, path, nil))
                }
            }
            for snapshot in snapshots { problems.AddRange(snapshot.Problems) }
            for var index = snapshots.Count - 1; index >= 0; index-- {
                ApplyLayer(values, snapshots[index], SettingsMergeKind.UnmanagedOverlay, normalizeFlags)
            }
            return SettingsSnapshot(values, problems)
        }

        private func ApplyLayer(target OrderedDictionary[string, JsonElement], source SettingsSnapshot,
                               kind SettingsMergeKind, normalizeFlags Func[JsonElement, JsonElement]) {
            for entry in source.LayerValues {
                let value = if entry.Key == "enabledFeatureFlags" { normalizeFlags(entry.Value) } else { entry.Value }
                SettingsMerge.Add(target, entry.Key, value, kind)
            }
        }

        private func ReadPolicy(value JsonElement?, source string) SettingsSnapshot {
            let projection = SettingsProjection("", SettingsRegistry.Product, source)
            return if value == nil { projection.Read(nil) } else { projection.ReadObject(value.Value) }
        }

        private func ApplyControls(values OrderedDictionary[string, JsonElement], managed OrderedDictionary[string, JsonElement]) {
            for key in []string{"enabledPlugins", "extraKnownMarketplaces", "strictKnownMarketplaces", "shellShortcut",
                "mcpRegistryUrl", "ifc", "sandbox", "permissions", "communication", "contentExclusions",
                "protectedPaths", "credentialPaths", "disableAutomations", "allowedMcpServers", "deniedMcpServers",
                "allowedUrls", "deniedUrls",
                "allowManagedHooksOnly", "allowManagedMcpServersOnly", "telemetry", "github"} {
                if !managed.TryGetValue(key, out var control) { continue }
                if key is "ifc" or "github" {
                    let field = if key == "ifc" { "sinkTools" } else { "mergePreApproval" }
                    if control.ValueKind != JsonValueKind.Object || !control.TryGetProperty(field, out let policy) { continue }
                    let subset = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
                    subset.Add(field, policy)
                    control = SettingsInput.EncodeObject(subset)
                }
                SettingsMerge.Add(values, key, control, SettingsMergeKind.ManagedControls)
            }
        }
    }
}
