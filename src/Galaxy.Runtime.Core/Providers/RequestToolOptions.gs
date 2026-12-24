package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Linq
import System.Text.Json

internal shared class RequestToolOptions {
    internal func Project(request JsonElement, allowedTools IReadOnlySet[string]?) IReadOnlyList[JsonElement]? {
        if request.ValueKind != JsonValueKind.Object || !request.TryGetProperty("tools", out let definitions) ||
            definitions.ValueKind != JsonValueKind.Array { return nil }
        let tools = List[JsonElement]()
        for tool in definitions.EnumerateArray() {
            if allowedTools == nil || (ToolName(tool) is string name && allowedTools.Contains(name)) { tools.Add(tool) }
        }
        return tools
    }

    internal func ValidateForcedChoice(choice JsonElement, toolNames IEnumerable[string?]) {
        let name = ToolName(choice)
        let mode = if choice.ValueKind == JsonValueKind.Object && choice.TryGetProperty("type", out let type) { type }
                   else { choice }
        let required = mode.ValueKind == JsonValueKind.String && (mode.ValueEquals("required") || mode.ValueEquals("any"))
        let unavailable = if name != nil { !toolNames.Any(tool -> string.Equals(tool, name, StringComparison.Ordinal)) }
                          else { required && !toolNames.Any() }
        if unavailable {
            throw ProviderHttpConfigurationException(InterfaceStrings.Format(StringKeys.S06_093))
        }
    }

    internal func ToolName(tool JsonElement) string? {
        if tool.ValueKind != JsonValueKind.Object { return nil }
        var shape = tool
        if tool.TryGetProperty("function", out let function) { shape = function }
        else if tool.TryGetProperty("custom", out let custom) { shape = custom }
        return if shape.ValueKind == JsonValueKind.Object && shape.TryGetProperty("name", out let name) &&
            name.ValueKind == JsonValueKind.String { name.GetString() } else { nil }
    }
}
