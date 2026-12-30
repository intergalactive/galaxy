package Galaxy.Runtime.Core

import System
import System.Text.Json

internal shared class OpaqueJsonEquality {
    // Client JSON may hold escaped lone surrogates, which JsonElement.DeepEquals cannot decode.
    // Identical bytes are equal; otherwise an undecodable pair is treated as different.
    internal func Same(left JsonElement, right JsonElement) bool {
        if left.ValueKind != right.ValueKind { return false }
        if left.ValueKind == JsonValueKind.Undefined { return true }
        if left.GetRawText() == right.GetRawText() { return true }
        try { return JsonElement.DeepEquals(left, right) }
        catch (InvalidOperationException) { return false }
    }
}
