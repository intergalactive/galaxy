package Galaxy.Base.Configuration

import Galaxy.Base.IO
import System
import System.Collections.Generic
import System.IO
import System.Text.Json

internal sealed class SettingsResolution(user SettingsSnapshot, machine JsonElement?, launch LaunchConfiguration? = nil) {
    private let baseline SettingsSnapshot = ReadPolicy(machine, "machine")

    internal func Resolve(repository RepositorySettings? = nil, options JsonElement? = nil,
                          clientManaged JsonElement? = nil, enforceManagedModelDefaults bool = false) SettingsSnapshot {
        let client = ReadPolicy(clientManaged, "client")
        let problems = List[ConfigurationProblem](baseline.Problems)
        problems.AddRange(client.Problems)
        problems.AddRange(user.Problems)
        let managed = OrderedDictionary[string, JsonElement](client.Values, StringComparer.Ordinal)
        SettingsMerge.Apply(managed, baseline.Values, SettingsMergeKind.ClientPolicy)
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
        SettingsMerge.Apply(values, user.Values, SettingsMergeKind.UnmanagedOverlay)
        let repo = repository?.Settings
        if repo != nil {
            problems.AddRange(repo.Problems)
            SettingsMerge.Apply(values, repo.Values, SettingsMergeKind.RepositoryFold)
        }
        ApplyControls(values, managed)

        if let proxy = launch?.ExplicitProxyMode {
            values["proxyMode"] = JsonElement.Parse(if proxy == ProxyMode.Ambient { "\"ambient\"" } else { "\"environment\"" })
        }
        if let level = launch?.ExplicitLogLevel {
            values["logLevel"] = JsonElement.Parse(switch level {
                case RuntimeLogLevel.Warn: "\"warning\""
                case RuntimeLogLevel.Trace: "\"all\""
                default: "\"" + level.ToString().ToLowerInvariant() + "\""
            })
        }
        let explicit = if options != nil { SettingsProjection("", SettingsRegistry.Product, "option").ReadObject(options.Value) } else { nil }
        if explicit != nil {
            problems.AddRange(explicit.Problems)
            SettingsMerge.Apply(values, explicit.Values, SettingsMergeKind.UnmanagedOverlay)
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
        return SettingsSnapshot(values, problems)
    }

    shared {
        internal func ReadUsers(sources IReadOnlyList[string]) SettingsSnapshot {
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
                SettingsMerge.Apply(values, snapshots[index].Values, SettingsMergeKind.UnmanagedOverlay)
            }
            return SettingsSnapshot(values, problems)
        }

        private func ReadPolicy(value JsonElement?, source string) SettingsSnapshot {
            let projection = SettingsProjection("", SettingsRegistry.Product, source)
            return if value == nil { projection.Read(nil) } else { projection.ReadObject(value.Value) }
        }

        private func ApplyControls(values OrderedDictionary[string, JsonElement], managed OrderedDictionary[string, JsonElement]) {
            for key in []string{"enabledPlugins", "extraKnownMarketplaces", "strictKnownMarketplaces", "shellShortcut",
                "mcpRegistryUrl", "ifc", "sandbox", "permissions", "communication", "contentExclusions",
                "protectedPaths", "credentialPaths", "disableAutomations", "allowedMcpServers", "deniedMcpServers",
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
