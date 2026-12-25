package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Text.Json

internal shared class RequestToolOptions {
    internal func Project(request JsonElement, allowedTools IReadOnlySet[string]?) IReadOnlyList[JsonElement]? {
        if request.ValueKind != JsonValueKind.Object || !request.TryGetProperty("tools", out let definitions) ||
            definitions.ValueKind != JsonValueKind.Array { return nil }
        let tools = List[JsonElement]()
        for tool in definitions.EnumerateArray() {
            if allowedTools == nil { tools.Add(tool) }
            else {
                let (_, name) = Identity(tool)
                if name != nil && allowedTools.Contains(name) { tools.Add(tool) }
            }
        }
        return tools
    }

    internal func ValidateForcedChoice(choice JsonElement, tools IReadOnlyList[JsonElement]?, client string?) {
        let (kind, name) = Identity(choice)
        let mode = if choice.ValueKind == JsonValueKind.Object && choice.TryGetProperty("type", out let type) { type }
                   else { choice }
        let required = mode.ValueKind == JsonValueKind.String && (mode.ValueEquals("required") || mode.ValueEquals("any"))
        if name == nil && !required { return }

        let distinguishesKinds = client is (ClientKind.Chat or ClientKind.Responses or ClientKind.WebSocketResponses)
        if tools != nil {
            for tool in tools {
                let (toolKind, toolName) = Identity(tool)
                if toolKind is not ("function" or "custom") || string.IsNullOrEmpty(toolName) ||
                    (tool.TryGetProperty("defer_loading", out let deferred) && deferred.ValueKind == JsonValueKind.True) { continue }
                if name == nil || (string.Equals(toolName, name, StringComparison.Ordinal) &&
                    (!distinguishesKinds || string.Equals(toolKind, kind, StringComparison.Ordinal))) { return }
            }
        }
        throw ProviderHttpConfigurationException(InterfaceStrings.Format(StringKeys.S06_093))
    }

    private func Identity(tool JsonElement) (string, string?) {
        if tool.ValueKind != JsonValueKind.Object { return ("", nil) }
        var kind = "function"
        var shape = tool
        if tool.TryGetProperty("function", out let function) {
            shape = function
        } else if tool.TryGetProperty("custom", out let custom) {
            kind = "custom"
            shape = custom
        }
        if tool.TryGetProperty("type", out let type) && type.ValueKind == JsonValueKind.String {
            kind = type.GetString()!!
        }
        let name = if shape.ValueKind == JsonValueKind.Object && shape.TryGetProperty("name", out let value) &&
            value.ValueKind == JsonValueKind.String { value.GetString() } else { nil }
        return (kind, name)
    }
}
