package Galaxy.Sdk

import System
import System.Text.Json

internal shared class SdkJsonMembers {
    internal func FindLast(value JsonElement, name string) JsonElement? {
        if value.ValueKind != JsonValueKind.Object { return nil }
        var found JsonElement? = nil
        // Visit in wire order and ignore names that cannot be decoded.
        for property in value.EnumerateObject() {
            try {
                if property.NameEquals(name) { found = property.Value }
            } catch (InvalidOperationException) {
            } catch (JsonException) { }
        }
        return found
    }
}
