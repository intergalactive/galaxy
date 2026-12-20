package Galaxy.Base.Configuration

import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.Linq
import System.Text
import System.Text.Json
import System.Text.RegularExpressions

internal enum SettingKind { String, Boolean, Integer, StringArray, BooleanMap }
internal enum SettingAudience { Public, Experimental }

internal sealed class SettingLeaf(path string, kind SettingKind, description string, defaultValue JsonElement? = nil,
                                  options ([]string)? = nil, audience SettingAudience = SettingAudience.Public,
                                  managedOnly bool = false, clampMin int32? = nil, clampMax int32? = nil,
                                  zeroOrAtLeast int32? = nil) {
    internal let Path string = path
    internal let Kind SettingKind = kind
    internal let Description string = description
    internal let DefaultValue JsonElement? = defaultValue
    internal let Options []string = options ?? Array.Empty[string]()
    internal let Audience SettingAudience = audience
    internal let ManagedOnly bool = managedOnly
    internal let ClampMin int32? = clampMin
    internal let ClampMax int32? = clampMax
    internal let ZeroOrAtLeast int32? = zeroOrAtLeast

    internal func Validate(value JsonElement) JsonElement? {
        switch Kind {
            case SettingKind.String: {
                return if value.ValueKind == JsonValueKind.String &&
                    (Options.Length == 0 || Options.Any(option -> value.ValueEquals(option))) { value } else { nil }
            }
            case SettingKind.Boolean: { return if IsSettingsBoolean(value) { value } else { nil } }
            case SettingKind.StringArray: {
                if value.ValueKind != JsonValueKind.Array { return nil }
                for item in value.EnumerateArray() {
                    if item.ValueKind != JsonValueKind.String { return nil }
                }
                return value
            }
            case SettingKind.BooleanMap: {
                if value.ValueKind != JsonValueKind.Object { return nil }
                for item in PersistenceJson.CopyObject(value) {
                    if !IsSettingsBoolean(item.Value) { return nil }
                }
                return value
            }
            case SettingKind.Integer: {
                if value.ValueKind != JsonValueKind.Number { return nil }
                let number = value.GetDouble()
                if !Double.IsFinite(number) || Math.Truncate(number) != number ||
                    (ZeroOrAtLeast != nil && number != 0 && number < ZeroOrAtLeast.Value) { return nil }
                if ClampMin != nil && number < ClampMin.Value { return Number(ClampMin.Value) }
                if ClampMax != nil && number > ClampMax.Value { return Number(ClampMax.Value) }
                return value
            }
            default: throw InvalidOperationException()
        }
    }

    private func Number(value int32) JsonElement ->
        JsonElement.Parse(value.ToString(System.Globalization.CultureInfo.InvariantCulture))
}

internal sealed class SettingsNode(name string, path string) {
    internal let Name string = name
    internal let Path string = path
    internal let Children SortedDictionary[string, SettingsNode] = SortedDictionary[string, SettingsNode](StringComparer.Ordinal)
    private let spellings Dictionary[string, SettingsNode] = Dictionary[string, SettingsNode](StringComparer.Ordinal)
    internal var Leaf SettingLeaf? = nil
    internal var Description string? = nil
    internal var BooleanAlias bool = false
    internal var ArrayItems bool = false

    internal func Find(name string) SettingsNode? ->
        if spellings.TryGetValue(Fold(name), out let child) { child } else { nil }

    internal func Add(path string) SettingsNode {
        var node = this
        for segment in path.Split('.') {
            if !node.Children.TryGetValue(segment, out var child) {
                child = SettingsNode(segment, if node.Path.Length == 0 { segment } else { node.Path + "." + segment })
                node.Children.Add(segment, child)
                // Allow optional separators at each canonical word boundary, including mixed forms.
                for spelling in Spellings(segment) { node.spellings.Add(Fold(spelling), child) }
            }
            node = child
        }
        return node
    }

    private func Fold(name string) string {
        let result = StringBuilder(name.Length)
        for ch in name {
            let _ = result.Append(if ch == '-' { '_' } else if Char.IsAsciiLetter(ch) { Char.ToLowerInvariant(ch) } else { ch })
        }
        return result.ToString()
    }

    private func Spellings(name string) List[string] {
        let result = List[string]{""}
        for ch in name {
            let count = result.Count
            for var i = 0; i < count; i++ {
                if Char.IsAsciiLetterUpper(ch) { result.Add(result[i] + "_" + ch) }
                result[i] += ch
            }
        }
        return result
    }

    internal func AliasPattern() string {
        let result = StringBuilder("^")
        for ch in Name {
            if Char.IsAsciiLetterUpper(ch) { let _ = result.Append("[-_]?") }
            if Char.IsAsciiLetter(ch) {
                let _ = result.Append('[').Append(Char.ToLowerInvariant(ch)).Append(Char.ToUpperInvariant(ch)).Append(']')
            } else {
                let _ = result.Append(Regex.Escape(ch.ToString()))
            }
        }
        // Unlike $, this also excludes names ending in a newline.
        return result.Append("(?![\\s\\S])").ToString()
    }

}

func IsSettingsBoolean(value JsonElement) bool ->
    value.ValueKind == JsonValueKind.True || value.ValueKind == JsonValueKind.False

internal sealed class SettingsMetadata {
    internal let Root SettingsNode = SettingsNode("", "")
    internal let Leaves []SettingLeaf

    internal init(leaves []SettingLeaf, groups [](string, string, bool)) {
        Leaves = leaves.OrderBy(leaf -> leaf.Path, StringComparer.Ordinal).ToArray()
        for group in groups {
            let (path, description, booleanAlias) = group
            let node = Root.Add(path)
            node.Description = description
            node.BooleanAlias = booleanAlias
        }
        // Reserve spellings without adopting another feature's validation or defaults.
        for path in []string{
            "sessionManagementTools.enabled", "sessionManagementTools.scope", "sessionManagementTools.list",
            "sessionManagementTools.create", "sessionManagementTools.message", "sessionManagementTools.close",
            "sessionManagementTools.rename", "ahpEnvironment.outgoingConnections.url",
            "ahpEnvironment.outgoingConnections.name", "ahpEnvironment.outgoingConnections.connect", "builtInAgents",
            "subagents.agents", "subagents.disabledSubagents", "subagents.maxConcurrency", "subagents.maxDepth",
            "subagents.contextManagementTools", "subagents.worktreeIsolation", "subagents.maxWorktrees",
            "subagents.transient", "subagents.reviewModel", "workflows.maxConcurrentRuns", "workflows.logPhaseNames",
            "workflows.defaultLimits.maxConcurrentSubagents", "workflows.defaultLimits.maxTotalSubagents",
            "statusLine.type", "statusLine.command", "statusLine.padding", "statusLine.refreshInterval",
            "footer.showModelEffort", "footer.showDirectory", "footer.showBranch", "footer.showContextWindow",
            "footer.showAgent", "footer.showCodeChanges", "footer.showSandbox", "footer.showYolo",
            "footer.showSchedules", "footer.showPullRequest", "footer.showCache", "footer.showCustom",
            "sidebar.enabled", "sidebar.showResumableSessions", "sidebar.showHeaderButtons", "sidebar.showCloseButton",
            "sidebar.hoverFocus", "sidebar.coloredHints", "sidebar.accentActiveSession", "sidebar.exitClosesSession",
            "sidebar.ctrlCClosesSession", "sandbox.enabled", "sandbox.addCurrentWorkingDirectory", "sandbox.allowBypass",
            "sandbox.allowDevToolAccess", "sandbox.sandboxMcpServers", "sandbox.sandboxLspServers", "sandbox.sandboxExtensions",
            "sandbox.credentials.envVars", "sandbox.userPolicy.filesystem.readwritePaths",
            "sandbox.userPolicy.filesystem.readonlyPaths", "sandbox.userPolicy.filesystem.deniedPaths",
            "sandbox.userPolicy.filesystem.enumeratePaths", "sandbox.userPolicy.network.allowOutbound",
            "sandbox.userPolicy.network.processEgress", "sandbox.userPolicy.network.allowLocalNetwork",
            "sandbox.userPolicy.network.allowedHosts", "sandbox.userPolicy.network.blockedHosts",
            "sandbox.userPolicy.network.proxy.url", "sandbox.userPolicy.network.proxy.username",
            "sandbox.userPolicy.network.proxy.password", "sandbox.userPolicy.seatbelt.keychainAccess",
            "sandbox.network.emptyAllowlistDeniesAll", "voice", "permissions.allow", "permissions.ask", "permissions.deny",
            "permissions.disableBypassPermissionsMode", "permissions.disableAssistedPermissionsMode", "permissions.examples",
            "hooks", "memory.enabled", "memory.consolidation", "memory.consolidationModel", "github.enabled",
            "github.hosts", "github.watch.auto", "github.watch.reviews", "github.watch.maxMinutes",
            "github.watch.maxConcurrent", "github.statusBlock", "github.completionGate", "github.mergePreApproval"} {
            let _ = Root.Add(path)
        }
        Root.Add("ahpEnvironment.outgoingConnections").ArrayItems = true
        for eventName in []string{"preToolUse", "preMcpToolCall", "postToolUse", "postToolUseFailure", "userPromptSubmitted",
            "userPromptTransformed", "sessionStart", "sessionEnd", "errorOccurred", "agentStop", "subagentStop",
            "subagentStart", "preCompact", "postCompact", "permissionRequest", "notification", "preModelRequest",
            "postModelRequest"} {
            let _ = Root.Add("hooks." + eventName)
        }
        for leaf in Leaves {
            let node = Root.Add(leaf.Path)
            node.Leaf = leaf
            node.Description = leaf.Description
        }
    }

}

internal shared class SettingsRegistry {
    internal let Product SettingsMetadata = SettingsMetadata(ProductLeaves(), [](string, string, bool){
        ("telemetry", SettingsStrings.Description("telemetry"), false),
        ("telemetry.capture", SettingsStrings.Description("telemetry.capture"), false),
        ("telemetry.headersProvider", SettingsStrings.Description("telemetry.headersProvider"), false)
    })

    private func ProductLeaves() []SettingLeaf {
        let leaves = List[SettingLeaf]{
            SettingLeaf("proxyMode", SettingKind.String, SettingsStrings.Description("proxyMode"),
                options: []string{"environment", "ambient"}),
            SettingLeaf("proxyUrl", SettingKind.String, SettingsStrings.Description("proxyUrl")),
            SettingLeaf("proxyKerberosServicePrincipal", SettingKind.String, SettingsStrings.Description("proxyKerberosServicePrincipal")),
            SettingLeaf("logLevel", SettingKind.String, SettingsStrings.Description("logLevel"),
                options: []string{"none", "error", "warning", "info", "debug", "all", "default"}),
            SettingLeaf("telemetry.headersProvider.path", SettingKind.String, SettingsStrings.Description("telemetry.headersProvider.path")),
            SettingLeaf("telemetry.headersProvider.args", SettingKind.StringArray, SettingsStrings.Description("telemetry.headersProvider.args")),
            SettingLeaf("telemetry.headersProvider.refreshIntervalMs", SettingKind.Integer,
                SettingsStrings.Description("telemetry.headersProvider.refreshIntervalMs")),
            SettingLeaf("enabledFeatureFlags", SettingKind.BooleanMap, SettingsStrings.Description("enabledFeatureFlags"))
        }
        for key in []string{"identity", "prompts", "responses", "toolArguments", "toolOutput", "policyDetail"} {
            let path = "telemetry.capture." + key
            leaves.Add(SettingLeaf(path, SettingKind.Boolean, SettingsStrings.Description(path), JsonElement.Parse("false")))
        }
        return leaves.ToArray()
    }
}
