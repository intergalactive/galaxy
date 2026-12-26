package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Text.Json

internal data class ToolIdentity(Kind string, Name string)
internal data class ForcedToolChoice(Named ToolIdentity? = nil, Allowed IReadOnlySet[ToolIdentity]? = nil)

internal shared class RequestToolOptions {
    internal func Project(request JsonElement, allowedTools IReadOnlySet[string]?) IReadOnlyList[JsonElement]? {
        if request.ValueKind != JsonValueKind.Object || !request.TryGetProperty("tools", out let definitions) ||
            definitions.ValueKind != JsonValueKind.Array { return nil }
        let tools = List[JsonElement]()
        for tool in definitions.EnumerateArray() {
            if allowedTools == nil { tools.Add(tool) }
            else {
                if let identity = CanonicalIdentity(tool) {
                    if allowedTools.Contains(identity.Name) { tools.Add(tool) }
                }
            }
        }
        return tools
    }

    internal func ReadForcedChoice(choice JsonElement) ForcedToolChoice? {
        let mode = if choice.ValueKind == JsonValueKind.String { choice.GetString() } else { Field(choice, "type") }
        if mode is ("required" or "any") { return ForcedToolChoice() }
        if mode is ("auto" or "none") { return nil }
        if mode == "allowed_tools" && choice.ValueKind == JsonValueKind.Object {
            let restriction = if choice.TryGetProperty("allowed_tools", out let nested) { nested } else { choice }
            return ReadRestriction(restriction, "required", nil)
        }
        if let identity = CanonicalIdentity(choice) { return ForcedToolChoice(Named: identity) }
        return nil
    }

    internal func ValidateModel(model ModelIdentity, providerType string) {
        if DisallowsForcedChoice(model.BehaviorId, providerType) ||
            (model.WireModel != model.BehaviorId && DisallowsForcedChoice(model.WireModel, providerType)) {
            throw Unsatisfiable()
        }
    }

    private func DisallowsForcedChoice(id string, providerType string) bool ->
        ModelCatalog.BuiltIn.FindIdentityRow(id, providerType)?.Id is
            ("claude-fable-5.1" or "claude-fable-5.2" or "claude-opus-5.5" or "claude-opus-5.6" or
             "claude-sonnet-5.5" or "claude-sonnet-5.6")

    internal func ValidateOffers(choice ForcedToolChoice, tools IReadOnlyList[JsonElement]?, client string?) {
        if tools != nil {
            for tool in tools {
                if !IsDeferred(tool) && CanonicalIdentity(tool) is ToolIdentity identity && IsClientTool(identity) &&
                    MatchesOffer(choice, identity, client) { return }
            }
        }
        throw Unsatisfiable()
    }

    internal func ValidateWireChoice(choice ForcedToolChoice, wire JsonElement, client string?) {
        let tools = Project(wire, nil)
        var config = wire
        if wire.ValueKind != JsonValueKind.Object ||
            (client == ClientKind.Interactions && !wire.TryGetProperty("generation_config", out config)) {
            throw Unsatisfiable()
        }
        if client == ClientKind.Anthropic && ProjectionField.Text(ProjectionField.Member(wire, "thinking"), "type") == "enabled" {
            throw Unsatisfiable()
        }
        if config.ValueKind == JsonValueKind.Object && config.TryGetProperty("tool_choice", out let value) {
            if ReadWireChoice(value, client) is ForcedToolChoice sent && PreservesChoice(choice, sent, client) &&
                HasWireOffer(sent, tools, client) { return }
        }
        throw Unsatisfiable()
    }

    private func ReadWireChoice(value JsonElement, client string?) ForcedToolChoice? {
        let responses = IsResponses(client)
        if value.ValueKind == JsonValueKind.String {
            return if ((client == ClientKind.Chat || responses) && value.ValueEquals("required")) ||
                (client == ClientKind.Interactions && value.ValueEquals("any")) { ForcedToolChoice() } else { nil }
        }
        if value.ValueKind != JsonValueKind.Object { return nil }
        let type = Field(value, "type")
        if client == ClientKind.Anthropic {
            if type == "any" { return ForcedToolChoice() }
            if type == "tool" && Field(value, "name") is string name {
                return ForcedToolChoice(Named: ToolIdentity("tool", name))
            }
            return nil
        }
        if type == "allowed_tools" && responses { return ReadRestriction(value, "required", client) }
        if ((type == "allowed_tools" && client == ClientKind.Chat) || client == ClientKind.Interactions) &&
            value.TryGetProperty("allowed_tools", out let nested) {
            return ReadRestriction(nested, if client == ClientKind.Interactions { "any" } else { "required" }, client)
        }
        if (client == ClientKind.Chat || responses) && WireIdentity(value, client) is ToolIdentity named {
            return ForcedToolChoice(Named: named)
        }
        return nil
    }

    private func ReadRestriction(restriction JsonElement, mode string, client string?) ForcedToolChoice? {
        if Field(restriction, "mode") != mode { return nil }
        let identities = HashSet[ToolIdentity]()
        if restriction.TryGetProperty("tools", out let tools) && tools.ValueKind == JsonValueKind.Array {
            for item in tools.EnumerateArray() {
                let identity = RestrictionIdentity(item, client)
                if identity == nil { return ForcedToolChoice(Allowed: HashSet[ToolIdentity]()) }
                let _ = identities.Add(identity)
            }
        }
        return ForcedToolChoice(Allowed: identities)
    }

    private func RestrictionIdentity(item JsonElement, client string?) ToolIdentity? {
        if client == ClientKind.Interactions {
            return if item.ValueKind == JsonValueKind.String { Named("function", item.GetString()) } else { nil }
        }
        if let kind = Field(item, "type") {
            if kind is ("function" or "custom") {
                return if client == nil { CanonicalIdentity(item) } else { WireIdentity(item, client) }
            }
            return ToolIdentity(kind, Field(item, "name") ?? Field(item, "server_label") ?? "")
        }
        return nil
    }

    private func PreservesChoice(original ForcedToolChoice, sent ForcedToolChoice, client string?) bool {
        if let allowed = original.Allowed {
            return sent.Allowed != nil && sent.Allowed.IsSubsetOf(allowed)
        }
        if let target = original.Named {
            if let selected = sent.Named {
                // Messages has one named choice for both canonical function and custom tools.
                return if client == ClientKind.Anthropic { selected.Name == target.Name }
                    else { SameIdentity(selected, target, client) }
            }
            return sent.Allowed != nil && sent.Allowed.Count == 1 && sent.Allowed.Contains(target)
        }
        return sent.Named == nil
    }

    private func HasWireOffer(choice ForcedToolChoice, tools IReadOnlyList[JsonElement]?, client string?) bool {
        if tools != nil {
            for tool in tools {
                if MatchesWireOffer(choice, tool, client) { return true }
                if IsResponses(client) && Field(tool, "type") == "namespace" && CanCallDirectly(tool, client) &&
                    tool.TryGetProperty("tools", out let members) && members.ValueKind == JsonValueKind.Array {
                    for member in members.EnumerateArray() {
                        if MatchesWireOffer(choice, member, client) { return true }
                    }
                }
            }
        }
        return false
    }

    private func MatchesWireOffer(choice ForcedToolChoice, tool JsonElement, client string?) bool ->
        WireIdentity(tool, client) is ToolIdentity identity && CanCallDirectly(tool, client) &&
            MatchesOffer(choice, identity, client)

    private func MatchesOffer(choice ForcedToolChoice, identity ToolIdentity, client string?) bool ->
        (choice.Named == nil || SameIdentity(choice.Named, identity, client)) &&
            (choice.Allowed == nil || choice.Allowed.Contains(identity))

    private func SameIdentity(choice ToolIdentity, offer ToolIdentity, client string?) bool ->
        string.Equals(choice.Name, offer.Name, StringComparison.Ordinal) &&
            (choice.Kind == offer.Kind || (client == ClientKind.Anthropic && choice.Kind == "tool"))

    private func CanCallDirectly(tool JsonElement, client string?) bool {
        if IsDeferred(tool) { return false }
        if !IsResponses(client) || !tool.TryGetProperty("allowed_callers", out let callers) { return true }
        if callers.ValueKind != JsonValueKind.Array { return false }
        for caller in callers.EnumerateArray() {
            if caller.ValueKind == JsonValueKind.String && caller.ValueEquals("direct") { return true }
        }
        return false
    }

    private func IsDeferred(tool JsonElement) bool ->
        tool.TryGetProperty("defer_loading", out let deferred) && deferred.ValueKind == JsonValueKind.True

    internal func Unsatisfiable() ProviderHttpConfigurationException ->
        ProviderHttpConfigurationException(InterfaceStrings.Format(StringKeys.S06_093))

    private func IsResponses(client string?) bool -> client is (ClientKind.Responses or ClientKind.WebSocketResponses)

    private func IsClientTool(identity ToolIdentity) bool -> identity.Kind is ("function" or "custom")

    private func WireIdentity(tool JsonElement, client string?) ToolIdentity? {
        if tool.ValueKind != JsonValueKind.Object { return nil }
        let kind = Field(tool, "type")
        if client == ClientKind.Chat {
            if kind is ("function" or "custom") && tool.TryGetProperty(kind, out let nested) {
                return Named(kind, Field(nested, "name"))
            }
            return nil
        }
        if IsResponses(client) { return FlatIdentity(tool) }
        if client == ClientKind.Anthropic && (kind == "custom" || !tool.TryGetProperty("type", out _)) {
            return Named("function", Field(tool, "name"))
        }
        if client == ClientKind.Interactions && kind == "function" { return FlatIdentity(tool) }
        return nil
    }

    private func FlatIdentity(tool JsonElement) ToolIdentity? {
        let kind = Field(tool, "type")
        return if kind is ("function" or "custom") { Named(kind, Field(tool, "name")) } else { nil }
    }

    private func CanonicalIdentity(tool JsonElement) ToolIdentity? {
        if tool.ValueKind != JsonValueKind.Object { return nil }
        let kind = Field(tool, "type") ?? (if tool.TryGetProperty("custom", out _) { "custom" } else { "function" })
        let shape = if tool.TryGetProperty(kind, out let nested) { nested } else { tool }
        return Named(kind, Field(shape, "name"))
    }

    private func Named(kind string, name string?) ToolIdentity? ->
        if string.IsNullOrEmpty(name) { nil } else { ToolIdentity(kind, name) }

    private func Field(value JsonElement, key string) string? ->
        if value.ValueKind == JsonValueKind.Object && value.TryGetProperty(key, out let field) &&
            field.ValueKind == JsonValueKind.String { field.GetString() } else { nil }
}
