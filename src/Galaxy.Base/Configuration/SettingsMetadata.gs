package Galaxy.Base.Configuration

import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.Linq
import System.Text
import System.Text.Json
import System.Text.RegularExpressions

internal enum SettingKind { String, Boolean, Integer, StringArray, BooleanMap, RetryStatusArray }
internal enum SettingAudience { Public, Experimental }

internal sealed class SettingLeaf(path string, kind SettingKind, description string, defaultValue JsonElement? = nil,
                                  options ([]string)? = nil, audience SettingAudience = SettingAudience.Public,
                                  managedOnly bool = false, clampMin int32? = nil, clampMax int32? = nil,
                                  zeroOrAtLeast int32? = nil, required bool = false, absolutePath bool = false) {
    private const NoNulPattern string = "^(?![\\s\\S]*\\u0000)"
    private const WindowsDrivePattern string = "[A-Za-z]:[\\\\/]"
    private const UncSharePattern string = "[^\\\\/]+[\\\\/][^\\\\/]+"
    private const VerbatimPrefixPattern string = "\\\\(?:\\\\\\?|\\?\\?)\\\\"
    private const DevicePrefixPattern string = "[\\\\/]{2}[?.][\\\\/]"
    private const WindowsPathPattern string = "(?:" + VerbatimPrefixPattern +
        "(?:[A-Za-z]:\\\\|[Uu][Nn][Cc]\\\\[^\\\\/]+\\\\[^\\\\/]+)|" +
        "(?!" + VerbatimPrefixPattern + ")" + DevicePrefixPattern +
        "(?:" + WindowsDrivePattern + "|[Uu][Nn][Cc][\\\\/]" + UncSharePattern + ")|" +
        WindowsDrivePattern + "|(?!" + DevicePrefixPattern + ")[\\\\/]{2}" + UncSharePattern + ")"
    internal const AbsolutePathPattern string = NoNulPattern + "(?:/|" + WindowsPathPattern + ")"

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
    internal let Required bool = required
    internal let AbsolutePath bool = absolutePath

    internal func Validate(value JsonElement) JsonElement? {
        switch Kind {
            case SettingKind.String: {
                return if value.ValueKind == JsonValueKind.String &&
                    (Options.Length == 0 || Options.Any(option -> value.ValueEquals(option))) &&
                    (!AbsolutePath || IsAbsolutePathString(value)) { value } else { nil }
            }
            case SettingKind.Boolean: { return if IsSettingsBoolean(value) { value } else { nil } }
            case SettingKind.RetryStatusArray: {
                let (_, error) = RetryStatusRange.Parse(value)
                return if error == nil { value } else { nil }
            }
            case SettingKind.StringArray: {
                if value.ValueKind != JsonValueKind.Array { return nil }
                for item in value.EnumerateArray() {
                    if item.ValueKind != JsonValueKind.String { return nil }
                }
                return value
            }
            case SettingKind.BooleanMap: {
                if value.ValueKind != JsonValueKind.Object { return nil }
                let entries = PersistenceJson.CopyObject(value)
                for item in entries {
                    if !IsSettingsBoolean(item.Value) { return nil }
                }
                return PersistenceJson.EncodeElement(entries)
            }
            case SettingKind.Integer: {
                if value.ValueKind != JsonValueKind.Number { return nil }
                let number = value.GetDouble()
                if !Double.IsFinite(number) || Math.Truncate(number) != number ||
                    (ZeroOrAtLeast != nil && number != 0 && number < ZeroOrAtLeast.Value) { return nil }
                if ClampMin != nil && number < ClampMin.Value { return Number(ClampMin.Value) }
                if ClampMax != nil && number > ClampMax.Value { return Number(ClampMax.Value) }
                if ClampMin != nil && ClampMax != nil { return Number(int32(number)) }
                return value
            }
            default: throw InvalidOperationException()
        }
    }

    private func IsAbsolutePathString(value JsonElement) bool {
        try { return IsAbsolutePath(value.GetString()!!) }
        catch (InvalidOperationException) { return false }
    }

    private func IsAbsolutePath(value string) bool {
        return if OperatingSystem.IsWindows() { IsAbsoluteWindowsPath(value) }
            else { System.IO.Path.IsPathFullyQualified(value) && !value.Contains('\0') }
    }

    shared {
        internal func IsAbsoluteWindowsPath(value string) bool ->
            Regex.IsMatch(value, NoNulPattern + WindowsPathPattern)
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
    internal var ClosedObject bool = false
    internal var ArrayItems bool = false
    internal var MapEntry SettingsNode? = nil

    internal func Find(name string) SettingsNode? ->
        if spellings.TryGetValue(Fold(name), out let child) { child } else { nil }

    internal func Add(path string) SettingsNode {
        var node = this
        for segment in path.Split('.') {
            if segment == "*" {
                node.MapEntry ??= SettingsNode(segment, node.Path + ".*")
                node = node.MapEntry!!
                continue
            }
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

internal sealed class SettingGroup(path string, description string, booleanAlias bool = false, closedObject bool = false) {
    internal let Path string = path
    internal let Description string = description
    internal let BooleanAlias bool = booleanAlias
    internal let ClosedObject bool = closedObject
}

internal sealed class SettingsMetadata {
    internal let Root SettingsNode = SettingsNode("", "")
    internal let Leaves []SettingLeaf

    internal init(leaves []SettingLeaf, groups []SettingGroup, productNames bool = false) {
        Leaves = leaves.OrderBy(leaf -> leaf.Path, StringComparer.Ordinal).ToArray()
        if productNames { SettingsNames.Reserve(Root) }
        for group in groups {
            let node = Root.Add(group.Path)
            node.Description = group.Description
            node.BooleanAlias = group.BooleanAlias
            node.ClosedObject = group.ClosedObject
        }
        for leaf in Leaves {
            let node = Root.Add(leaf.Path)
            node.Leaf = leaf
            node.Description = leaf.Description
        }
    }

}

internal shared class SettingsRegistry {
    internal let Product SettingsMetadata = SettingsMetadata(ProductLeaves(), []SettingGroup{
        SettingGroup("memory", SettingsStrings.Description("memory"), booleanAlias: true),
        SettingGroup("service", SettingsStrings.Description("service")),
        SettingGroup("service.agent", SettingsStrings.Description("service.agent")),
        SettingGroup("service.agent.retryPolicy", SettingsStrings.Description("service.agent.retryPolicy")),
        SettingGroup("telemetry", SettingsStrings.Description("telemetry")),
        SettingGroup("tools", SettingsStrings.Description("tools")),
        SettingGroup("tools.largeOutput", SettingsStrings.Description("tools.largeOutput")),
        SettingGroup("telemetry.capture", SettingsStrings.Description("telemetry.capture")),
        SettingGroup("telemetry.headersProvider", SettingsStrings.Description("telemetry.headersProvider"), closedObject: true)
    }, productNames: true)

    private func ProductLeaves() []SettingLeaf {
        let leaves = List[SettingLeaf]{
            SettingLeaf("proxyMode", SettingKind.String, SettingsStrings.Description("proxyMode"),
                options: []string{"environment", "ambient"}),
            SettingLeaf("proxyUrl", SettingKind.String, SettingsStrings.Description("proxyUrl")),
            SettingLeaf("proxyKerberosServicePrincipal", SettingKind.String, SettingsStrings.Description("proxyKerberosServicePrincipal")),
            SettingLeaf("logLevel", SettingKind.String, SettingsStrings.Description("logLevel"),
                options: []string{"none", "error", "warning", "info", "debug", "all", "default"}),
            SettingLeaf("service.agent.modelFamily", SettingKind.String, SettingsStrings.Description("service.agent.modelFamily")),
            SettingLeaf("telemetry.headersProvider.path", SettingKind.String,
                SettingsStrings.Description("telemetry.headersProvider.path"), required: true, absolutePath: true),
            SettingLeaf("telemetry.headersProvider.args", SettingKind.StringArray,
                SettingsStrings.Description("telemetry.headersProvider.args"), JsonElement.Parse("[]")),
            SettingLeaf("telemetry.headersProvider.refreshIntervalMs", SettingKind.Integer,
                SettingsStrings.Description("telemetry.headersProvider.refreshIntervalMs"), JsonElement.Parse("900000"),
                clampMin: 60000, clampMax: 86400000),
            SettingLeaf("tools.largeOutput.enabled", SettingKind.Boolean, SettingsStrings.Description("tools.largeOutput.enabled"),
                JsonElement.Parse("true")),
            SettingLeaf("tools.largeOutput.maxSizeBytes", SettingKind.Integer, SettingsStrings.Description("tools.largeOutput.maxSizeBytes"),
                JsonElement.Parse("20480")),
            SettingLeaf("tools.largeOutput.outputDir", SettingKind.String, SettingsStrings.Description("tools.largeOutput.outputDir")),
            SettingLeaf(RetryStatusRange.SettingPath, SettingKind.RetryStatusArray,
                SettingsStrings.Description(RetryStatusRange.SettingPath), JsonElement.Parse("[]")),
            SettingLeaf("enabledFeatureFlags", SettingKind.BooleanMap, SettingsStrings.Description("enabledFeatureFlags"))
        }
        for key in []string{"identity", "prompts", "responses", "toolArguments", "toolOutput", "policyDetail"} {
            let path = "telemetry.capture." + key
            leaves.Add(SettingLeaf(path, SettingKind.Boolean, SettingsStrings.Description(path), JsonElement.Parse("false")))
        }
        return leaves.ToArray()
    }
}
