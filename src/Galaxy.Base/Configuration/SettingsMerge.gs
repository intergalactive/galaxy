package Galaxy.Base.Configuration

import System
import System.Collections.Generic
import System.Linq
import System.Text.Json

internal enum SettingsMergeKind { Overlay, UnmanagedOverlay, RepositoryStack, RepositoryFold, ClientPolicy, ManagedControls }

internal shared class SettingsMerge {
    internal const HeadersProviderPath string = "telemetry.headersProvider"
    // Keep an invalid provider distinct from an absent one until all layers have merged.
    internal let DisabledHeadersProvider JsonElement = JsonElement.Parse("null")
    internal let True JsonElement = JsonElement.Parse("true")
    private let False JsonElement = JsonElement.Parse("false")
    private let Disable JsonElement = JsonElement.Parse("\"disable\"")
    private let EmptyArray JsonElement = JsonElement.Parse("[]")
    private let EmptyObject JsonElement = JsonElement.Parse("{}")

    internal func EffectiveValues(values IReadOnlyDictionary[string, JsonElement]) IReadOnlyDictionary[string, JsonElement] {
        if !values.TryGetValue("telemetry", out let telemetry) || telemetry.ValueKind != JsonValueKind.Object ||
            !telemetry.TryGetProperty("headersProvider", out let provider) || provider.ValueKind != JsonValueKind.Null {
            return values
        }
        let fields = PersistenceJson.CopyObject(telemetry)
        let _ = fields.Remove("headersProvider")
        let effective = OrderedDictionary[string, JsonElement](values, StringComparer.Ordinal)
        effective["telemetry"] = SettingsInput.EncodeObject(fields)
        return System.Collections.ObjectModel.ReadOnlyDictionary[string, JsonElement](effective)
    }

    internal func Apply(target OrderedDictionary[string, JsonElement], source IReadOnlyDictionary[string, JsonElement],
                        kind SettingsMergeKind) {
        for entry in source { Add(target, entry.Key, entry.Value, kind) }
    }

    internal func Add(target OrderedDictionary[string, JsonElement], path string, value JsonElement, kind SettingsMergeKind) {
        let current JsonElement? = if target.TryGetValue(path, out let old) { old } else { nil }
        let merged = Merge(path, current, value, kind)
        if merged != nil { target[path] = merged.Value }
    }

    private func Merge(path string, lower JsonElement?, upper JsonElement, kind SettingsMergeKind) JsonElement? {
        if (kind is SettingsMergeKind.UnmanagedOverlay or SettingsMergeKind.RepositoryStack) && IsManagedOnly(path) {
            return lower
        }
        if path == HeadersProviderPath && upper.ValueKind == JsonValueKind.Null { return upper }
        if path == "permissions.disableBypassPermissionsMode" { return Disable }
        if path == "respectGitignore" && kind == SettingsMergeKind.RepositoryFold {
            return if lower?.ValueKind == JsonValueKind.False && upper.ValueKind != JsonValueKind.True { False } else { True }
        }
        if path == "strictKnownMarketplaces" && kind == SettingsMergeKind.RepositoryFold { return lower ?? upper }
        if path is "enabledPlugins" or "extraKnownMarketplaces" or "enabledFeatureFlags" {
            if upper.ValueKind != JsonValueKind.Object { return lower }
            let entries = ObjectOrEmpty(lower)
            for entry in PersistenceJson.CopyObject(upper) { entries[entry.Key] = entry.Value }
            return SettingsInput.EncodeObject(entries)
        }
        if path is "verifier.rules" or "verifier.formatters" {
            if upper.ValueKind != JsonValueKind.Array { return lower }
            if kind == SettingsMergeKind.RepositoryStack { return upper }
            return if kind == SettingsMergeKind.RepositoryFold { NamedUnion(lower, upper) } else { NamedUnion(upper, lower) }
        }
        if path.StartsWith("hooks.", StringComparison.Ordinal) {
            return if upper.ValueKind == JsonValueKind.Array { Concat(lower, upper) } else { lower }
        }
        if kind == SettingsMergeKind.RepositoryFold &&
           ((path is "deniedUrls" or "disabledMcpServers" or "disabledSkills") || RepositorySettingsResolver.IsDirectoryKey(path)) {
            return if upper.ValueKind == JsonValueKind.Array { Union(lower, upper) } else { lower }
        }
        if kind is SettingsMergeKind.ClientPolicy or SettingsMergeKind.ManagedControls {
            if path is "deniedMcpServers" or "deniedUrls" or "contentExclusions" or "ifc.sinkTools" or
                      "protectedPaths.add" or "credentialPaths.add" or
                      "permissions.ask" or "permissions.deny" or "sandbox.userPolicy.filesystem.deniedPaths" or
                      "sandbox.userPolicy.network.blockedHosts" {
                return Union(lower, upper)
            }
            if path is "strictKnownMarketplaces" or "allowedMcpServers" or "allowedUrls" or "github.mergePreApproval" or "permissions.allow" or
                      "permissions.limitTo" or "sandbox.userPolicy.filesystem.readwritePaths" or
                      "sandbox.userPolicy.filesystem.readonlyPaths" or "sandbox.userPolicy.filesystem.enumeratePaths" {
                return if kind == SettingsMergeKind.ClientPolicy || path.StartsWith("sandbox.", StringComparison.Ordinal) {
                    Intersect(lower, upper)
                } else { upper }
            }
            if path is "allowManagedHooksOnly" or "allowManagedMcpServersOnly" or "disableAutomations" or
                      "protectedPaths.locked" or "credentialPaths.locked" or "permissions.disableAssistedPermissionsMode" or
                      "sandbox.enabled" or "sandbox.failIfUnavailable" or "sandbox.sandboxMcpServers" or
                      "sandbox.sandboxLspServers" or "sandbox.sandboxExtensions" or "sandbox.network.emptyAllowlistDeniesAll" {
                return if lower?.ValueKind == JsonValueKind.True || upper.ValueKind == JsonValueKind.True { True } else { upper }
            }
            if path is "sandbox.allowBypass" or "sandbox.addCurrentWorkingDirectory" or "sandbox.allowDevToolAccess" or
                      "sandbox.userPolicy.network.allowOutbound" or "sandbox.userPolicy.network.allowLocalNetwork" or
                      "sandbox.userPolicy.seatbelt.keychainAccess" {
                return if lower?.ValueKind == JsonValueKind.False || upper.ValueKind == JsonValueKind.False { False } else { upper }
            }
            if path == "sandbox.userPolicy.network.processEgress" {
                return if lower != nil && EgressRank(lower.Value) > EgressRank(upper) { lower } else { upper }
            }
            if path == "sandbox.learningMode" {
                return if TextEquals(lower, "deny") || TextEquals(upper, "deny") { JsonElement.Parse("\"deny\"") } else { upper }
            }
        }
        if IsObjectGroup(path, kind) {
            if upper.ValueKind != JsonValueKind.Object {
                return if kind is SettingsMergeKind.Overlay or SettingsMergeKind.UnmanagedOverlay { upper } else { lower }
            }
            let entries = ObjectOrEmpty(lower)
            for entry in PersistenceJson.CopyObject(upper) {
                let existing JsonElement? = if entries.TryGetValue(entry.Key, out let old) { old } else { nil }
                let value = Merge(path + "." + entry.Key, existing, entry.Value, kind)
                if value != nil { entries[entry.Key] = value.Value }
            }
            if path == "sandbox" && (kind is SettingsMergeKind.ClientPolicy or SettingsMergeKind.ManagedControls) {
                MergeSandboxHosts(entries, lower, upper)
            }
            return SettingsInput.EncodeObject(entries)
        }
        return upper
    }

    internal func IsManagedOnly(path string) bool ->
        path is "allowedMcpServers" or "deniedMcpServers" or "allowManagedHooksOnly" or "allowManagedMcpServersOnly" or
            "communication" or "contentExclusions" or "disableAutomations" or "permissions.allow" or
            "permissions.ask" or "permissions.deny" or "permissions.limitTo" or "permissions.examples" or
            "sandbox.network.emptyAllowlistDeniesAll" or "protectedPaths.locked" or "credentialPaths.locked" or
            "telemetry.exporter"

    private func IsObjectGroup(path string, kind SettingsMergeKind) bool {
        if path is "communication" or "sandbox.userPolicy.network.proxy" { return false }
        if kind is SettingsMergeKind.RepositoryStack or SettingsMergeKind.RepositoryFold {
            return path is "hooks" or "permissions" or "verifier"
        }
        var node = SettingsRegistry.Product.Root
        for name in path.Split('.') {
            let child = node.Find(name)
            if child == nil { return false }
            node = child
        }
        return node.Leaf == nil && !node.ArrayItems && node.MapEntry == nil && node.Children.Count != 0
    }

    private func EgressRank(value JsonElement) int32 {
        if TextEquals(value, "none") { return 2 }
        if TextEquals(value, "devRegistries") { return 1 }
        return 0
    }

    private func TextEquals(value JsonElement?, expected string) bool ->
        value?.ValueKind == JsonValueKind.String && value.Value.ValueEquals(expected)

    private func Member(value JsonElement?, key string) JsonElement? ->
        if value?.ValueKind == JsonValueKind.Object && value.Value.TryGetProperty(key, out let field) { field } else { nil }

    private func MergeSandboxHosts(target OrderedDictionary[string, JsonElement], lower JsonElement?, upper JsonElement) {
        let left = Member(Member(Member(lower, "userPolicy"), "network"), "allowedHosts")
        let right = Member(Member(Member(upper, "userPolicy"), "network"), "allowedHosts")
        let leftDenies = Member(Member(lower, "network"), "emptyAllowlistDeniesAll")?.ValueKind == JsonValueKind.True
        let rightDenies = Member(Member(upper, "network"), "emptyAllowlistDeniesAll")?.ValueKind == JsonValueKind.True
        let limitLeft = left?.ValueKind == JsonValueKind.Array && (left.Value.GetArrayLength() > 0 || leftDenies)
        let limitRight = right?.ValueKind == JsonValueKind.Array && (right.Value.GetArrayLength() > 0 || rightDenies)
        if !limitLeft && !limitRight { return }
        let combined = if limitLeft && limitRight { Intersect(left, right.Value) }
                       else if limitRight { right.Value } else { left.Value }
        let policy = ObjectOrEmpty(if target.TryGetValue("userPolicy", out let oldPolicy) { oldPolicy } else { nil })
        let network = ObjectOrEmpty(if policy.TryGetValue("network", out let oldNetwork) { oldNetwork } else { nil })
        network["allowedHosts"] = combined
        policy["network"] = SettingsInput.EncodeObject(network)
        target["userPolicy"] = SettingsInput.EncodeObject(policy)
        if combined.GetArrayLength() == 0 {
            let controls = ObjectOrEmpty(if target.TryGetValue("network", out let oldControls) { oldControls } else { nil })
            controls["emptyAllowlistDeniesAll"] = True
            target["network"] = SettingsInput.EncodeObject(controls)
        }
    }

    private func ObjectOrEmpty(value JsonElement?) OrderedDictionary[string, JsonElement] ->
        PersistenceJson.CopyObject(if value?.ValueKind == JsonValueKind.Object { value.Value } else { EmptyObject })

    private func ArrayItems(value JsonElement?) IEnumerable[JsonElement] ->
        (if value?.ValueKind == JsonValueKind.Array { value.Value } else { EmptyArray }).EnumerateArray()

    private func ArrayValue(items IEnumerable[JsonElement]) JsonElement ->
        SettingsInput.Encode(writer -> {
            writer.WriteStartArray()
            for item in items { SettingsInput.WriteRaw(writer, item) }
            writer.WriteEndArray()
        })

    private func Concat(lower JsonElement?, upper JsonElement?) JsonElement ->
        ArrayValue(ArrayItems(lower).Concat(ArrayItems(upper)))

    private func Union(lower JsonElement?, upper JsonElement?) JsonElement {
        let result = List[JsonElement]()
        let strings = HashSet[string](StringComparer.Ordinal)
        for item in ArrayItems(lower).Concat(ArrayItems(upper)) {
            if item.ValueKind == JsonValueKind.String {
                if strings.Add(PersistenceJson.DecodeString(item)) { result.Add(item) }
            } else if !result.Any(other -> JsonElement.DeepEquals(other, item)) { result.Add(item) }
        }
        return ArrayValue(result)
    }

    private func Intersect(lower JsonElement?, upper JsonElement) JsonElement {
        if lower == nil { return if upper.ValueKind == JsonValueKind.Array { upper } else { EmptyArray } }
        let candidates = ArrayItems(lower)
        return ArrayValue(ArrayItems(upper).Where(item -> candidates.Any(other -> JsonElement.DeepEquals(other, item))))
    }

    private func NamedUnion(first JsonElement?, second JsonElement?) JsonElement {
        let names = HashSet[string](StringComparer.Ordinal)
        return ArrayValue(ArrayItems(first).Concat(ArrayItems(second)).Where(item ->
            item.ValueKind == JsonValueKind.Object && item.TryGetProperty("name", out let name) &&
            name.ValueKind == JsonValueKind.String && names.Add(PersistenceJson.DecodeString(name))))
    }
}
