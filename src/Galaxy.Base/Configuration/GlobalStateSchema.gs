package Galaxy.Base.Configuration

import System
import System.Collections.Generic
import System.Text
import System.Text.Json

internal shared class GlobalStateSchema {
    private let names Dictionary[string, string] = BuildNames()

    private func BuildNames() Dictionary[string, string] {
        let result = Dictionary[string, string](StringComparer.Ordinal)
        for key in []string{"authTokens", "signInTokens", "trustedFolders", "installedPlugins", "marketplaces",
            "defaultMarketplace", "recentModelIds", "askedSetupTerminals", "suppressInitFolders",
            "sandboxOnboardingShown", "sandboxCredentialProxyCaDeclined"} {
            result[key.ToLowerInvariant()] = key
            result[Snake(key)] = key
        }
        return result
    }

    private func Snake(canonical string) string {
        let result = StringBuilder()
        for ch in canonical {
            if Char.IsAsciiLetterUpper(ch) { let _ = result.Append('_') }
            let _ = result.Append(Char.ToLowerInvariant(ch))
        }
        return result.ToString()
    }

    private func Fold(key string) string -> key.Replace('-', '_').ToLowerInvariant()

    internal func Normalize(key string) string? ->
        if names.TryGetValue(Fold(key), out let canonical) { canonical } else { nil }

    internal func Validate(key string, value JsonElement) JsonElement? {
        switch key {
            case "trustedFolders" or "recentModelIds" or "askedSetupTerminals" or "suppressInitFolders": {
                if value.ValueKind != JsonValueKind.Array { return nil }
                for entry in value.EnumerateArray() {
                    if entry.ValueKind != JsonValueKind.String { return nil }
                }
                return value
            }
            case "installedPlugins": { return if value.ValueKind == JsonValueKind.Array { value } else { nil } }
            case "sandboxOnboardingShown" or "sandboxCredentialProxyCaDeclined": { return if IsBoolean(value) { value } else { nil } }
            case "authTokens" or "signInTokens": { return ValidateMap(value, false) }
            case "marketplaces": { return ValidateMap(value, true) }
            case "defaultMarketplace": { return ValidateRecord(value, key) }
            default: { return value }
        }
    }

    private func ValidateMap(value JsonElement, marketplace bool) JsonElement? {
        if value.ValueKind != JsonValueKind.Object { return nil }
        let entries = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
        var changed = false
        for entry in value.EnumerateObject() {
            let record = ValidateRecord(entry.Value, if marketplace { "marketplaces" } else { "authTokens" })
            if record == nil || !entries.TryAdd(PersistenceJson.DecodeName(entry), record.Value) { return nil }
            changed = changed || !record.Value.Equals(entry.Value)
        }
        return if changed { PersistenceJson.EncodeElement(entries) } else { value }
    }

    private func ValidateRecord(value JsonElement, type string) JsonElement? {
        if value.ValueKind != JsonValueKind.Object { return nil }
        let fields = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
        var changed = false
        for field in value.EnumerateObject() {
            let name = PersistenceJson.DecodeName(field)
            let folded = Fold(name)
            let canonical =
                if type == "authTokens" && folded == "token" { "token" }
                else if type == "marketplaces" && (folded == "source" || folded == "default") { folded }
                else if type == "defaultMarketplace" && (folded == "registeredat" || folded == "registered_at") { "registeredAt" }
                else if type == "defaultMarketplace" && (folded == "removedat" || folded == "removed_at") { "removedAt" }
                else { name }
            if canonical == "default" && type == "marketplaces" {
                if !IsBoolean(field.Value) { return nil }
            } else if type == "marketplaces" && canonical == "source" {
                if field.Value.ValueKind != JsonValueKind.String && field.Value.ValueKind != JsonValueKind.Object {
                    return nil
                }
            } else if (type == "authTokens" && canonical == "token") ||
                (type == "defaultMarketplace" && (canonical == "registeredAt" || canonical == "removedAt")) {
                if field.Value.ValueKind != JsonValueKind.String { return nil }
            }
            if !fields.TryAdd(canonical, field.Value) { return nil }
            changed = changed || canonical != name
        }
        if (type == "authTokens" && !fields.ContainsKey("token")) ||
            (type == "marketplaces" && !fields.ContainsKey("source")) { return nil }
        return if changed { PersistenceJson.EncodeElement(fields) } else { value }
    }

    private func IsBoolean(value JsonElement) bool ->
        value.ValueKind == JsonValueKind.True || value.ValueKind == JsonValueKind.False
}
