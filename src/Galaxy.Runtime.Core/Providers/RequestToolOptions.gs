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
        let mode = if choice.ValueKind == JsonValueKind.Object && choice.TryGetProperty("type", out let type) { type }
                   else { choice }
        if mode.ValueKind == JsonValueKind.String {
            if mode.ValueEquals("required") || mode.ValueEquals("any") { return ForcedToolChoice("", nil) }
            if mode.ValueEquals("auto") || mode.ValueEquals("none") { return nil }
        }
        return if name != nil { ForcedToolChoice(kind, name) } else { nil }
    }

    internal func ValidateModel(behaviorId string, providerType string) {
        let model = ModelCatalog.BuiltIn.FindIdentityRow(behaviorId, providerType)
        if model?.Id is ("claude-fable-5.1" or "claude-fable-5.2" or "claude-opus-5.5" or "claude-sonnet-5.5") {
            throw Unsatisfiable()
        }
    }

    internal func ValidateOffers(choice ForcedToolChoice, tools IReadOnlyList[JsonElement]?, client string?) {
        if !HasOffer(choice, tools, client) { throw Unsatisfiable() }
    }

    internal func ValidateWireChoice(choice ForcedToolChoice, wire JsonElement, client string?) {
        let tools = Project(wire, nil)
        ValidateOffers(choice, tools, client)
        var config = wire
        if client == ClientKind.Interactions && !wire.TryGetProperty("generation_config", out config) {
            throw Unsatisfiable()
        }
        if config.ValueKind == JsonValueKind.Object && config.TryGetProperty("tool_choice", out let value) {
            if ReadForcedChoice(value) is ForcedToolChoice sent && SameChoice(choice, sent.Kind, sent.Name, client) &&
                (client != ClientKind.Anthropic || sent.Name == nil || sent.Kind == "tool" || sent.Kind == choice.Kind) { return }
            if MatchesRestrictedChoice(choice, value, tools, client) { return }
        }
        throw Unsatisfiable()
    }

    private func HasOffer(choice ForcedToolChoice, tools IReadOnlyList[JsonElement]?, client string?) bool {
        if tools != nil {
            for tool in tools {
                if MatchesOffer(choice, tool, client) { return true }
                if client is (ClientKind.Responses or ClientKind.WebSocketResponses) &&
                    tool.ValueKind == JsonValueKind.Object && tool.TryGetProperty("type", out let type) &&
                    type.ValueKind == JsonValueKind.String && type.ValueEquals("namespace") &&
                    !IsDeferred(tool) && tool.TryGetProperty("tools", out let members) && members.ValueKind == JsonValueKind.Array {
                    for member in members.EnumerateArray() {
                        if MatchesOffer(choice, member, client) { return true }
                    }
                }
            }
        }
        return false
    }

    private func MatchesRestrictedChoice(choice ForcedToolChoice, value JsonElement, tools IReadOnlyList[JsonElement]?,
                                         client string?) bool {
        if value.ValueKind != JsonValueKind.Object { return false }
        let interactions = client == ClientKind.Interactions
        var restriction = value
        if interactions {
            if !value.TryGetProperty("allowed_tools", out restriction) || restriction.ValueKind != JsonValueKind.Object { return false }
        } else if client is not (ClientKind.Responses or ClientKind.WebSocketResponses) ||
            !value.TryGetProperty("type", out let type) || type.ValueKind != JsonValueKind.String ||
            !type.ValueEquals("allowed_tools") { return false }

        if !restriction.TryGetProperty("mode", out let mode) || mode.ValueKind != JsonValueKind.String ||
            !mode.ValueEquals(if interactions { "any" } else { "required" }) ||
            !restriction.TryGetProperty("tools", out let allowed) || allowed.ValueKind != JsonValueKind.Array ||
            (choice.Name != nil && allowed.GetArrayLength() != 1) { return false }
        for item in allowed.EnumerateArray() {
            let (kind, name) = if interactions && item.ValueKind == JsonValueKind.String {
                ("function", item.GetString())
            } else { Identity(item) }
            if name != nil && (choice.Name == nil || SameChoice(choice, kind, name, client)) &&
                HasOffer(ForcedToolChoice(kind, name), tools, client) { return true }
        }
        return false
    }

    private func MatchesOffer(choice ForcedToolChoice, tool JsonElement, client string?) bool {
        let (kind, name) = Identity(tool)
        return kind is ("function" or "custom") && !string.IsNullOrEmpty(name) && !IsDeferred(tool) &&
            (choice.Name == nil || SameChoice(choice, kind, name, client))
    }

    private func SameChoice(choice ForcedToolChoice, kind string, name string?, client string?) bool ->
        string.Equals(choice.Name, name, StringComparison.Ordinal) &&
            (choice.Name == nil || client == ClientKind.Anthropic ||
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
