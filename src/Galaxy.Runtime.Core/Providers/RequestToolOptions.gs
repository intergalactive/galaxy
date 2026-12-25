package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Text.Json

internal data class ForcedToolChoice(Kind string, Name string?)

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

    internal func ReadForcedChoice(choice JsonElement) ForcedToolChoice? {
        let (kind, name) = Identity(choice)
        if name != nil { return ForcedToolChoice(kind, name) }
        let mode = if choice.ValueKind == JsonValueKind.Object && choice.TryGetProperty("type", out let type) { type }
                   else { choice }
        let required = mode.ValueKind == JsonValueKind.String && (mode.ValueEquals("required") || mode.ValueEquals("any"))
        return if required { ForcedToolChoice("", nil) } else { nil }
    }

    internal func ValidateModel(behaviorId string, providerType string) {
        let model = ModelCatalog.BuiltIn.FindIdentityRow(behaviorId, providerType)
        if model?.Id is ("claude-fable-5.1" or "claude-fable-5.2" or "claude-opus-5.5" or "claude-sonnet-5.5") {
            throw Unsatisfiable()
        }
    }

    internal func ValidateOffers(choice ForcedToolChoice, tools IReadOnlyList[JsonElement]?, client string?) {
        if tools != nil {
            for tool in tools {
                if MatchesOffer(choice, tool, client) { return }
                if client is (ClientKind.Responses or ClientKind.WebSocketResponses) &&
                    tool.ValueKind == JsonValueKind.Object && tool.TryGetProperty("type", out let type) &&
                    type.ValueKind == JsonValueKind.String && type.ValueEquals("namespace") &&
                    !IsDeferred(tool) && tool.TryGetProperty("tools", out let members) && members.ValueKind == JsonValueKind.Array {
                    for member in members.EnumerateArray() {
                        if MatchesOffer(choice, member, client) { return }
                    }
                }
            }
        }
        throw Unsatisfiable()
    }

    internal func ValidateWireChoice(choice ForcedToolChoice, wire JsonElement, client string?) {
        ValidateOffers(choice, Project(wire, nil), client)
        if client is not (ClientKind.Chat or ClientKind.Anthropic) { return }
        if wire.TryGetProperty("tool_choice", out let value) && ReadForcedChoice(value) is ForcedToolChoice sent &&
            SameChoice(choice, sent.Kind, sent.Name, client) { return }
        throw Unsatisfiable()
    }

    private func MatchesOffer(choice ForcedToolChoice, tool JsonElement, client string?) bool {
        let (kind, name) = Identity(tool)
        return kind is ("function" or "custom") && !string.IsNullOrEmpty(name) && !IsDeferred(tool) &&
            (choice.Name == nil || SameChoice(choice, kind, name, client))
    }

    private func SameChoice(choice ForcedToolChoice, kind string, name string?, client string?) bool ->
        string.Equals(choice.Name, name, StringComparison.Ordinal) &&
            (choice.Name == nil || client is not (ClientKind.Chat or ClientKind.Responses or ClientKind.WebSocketResponses) ||
                string.Equals(choice.Kind, kind, StringComparison.Ordinal))

    private func IsDeferred(tool JsonElement) bool ->
        tool.TryGetProperty("defer_loading", out let deferred) && deferred.ValueKind == JsonValueKind.True

    private func Unsatisfiable() ProviderHttpConfigurationException ->
        ProviderHttpConfigurationException(InterfaceStrings.Format(StringKeys.S06_093))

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
