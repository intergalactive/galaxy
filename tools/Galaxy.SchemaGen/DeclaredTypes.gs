package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Text.Json

internal shared class DeclaredTypes {
    internal const Object int32 = 1
    internal const Array int32 = 2
    internal const String int32 = 4
    internal const Boolean int32 = 8
    internal const Integer int32 = 16
    internal const Number int32 = 48
    internal const Null int32 = 64
    private const All int32 = 127

    internal func ForWire(references ApiReferences, schema JsonElement, inheritedAnchor JsonElement?,
                          choice NullableChoice? = nil, opaqueRaw bool = false) int32 {
        let anchor = references.UpdateDynamicAnchor(schema, inheritedAnchor)
        return Analyze(schema, node ->
            TryTarget(references, node, "$$ref", references.UpdateDynamicAnchor(node, anchor)), choice, opaqueRaw)
    }

    internal func Analyze(schema JsonElement, resolve Func[JsonElement, JsonElement?],
                          choice NullableChoice? = nil, opaqueRaw bool = false) int32 {
        return Collect(schema, resolve, choice, HashSet[JsonElement](), opaqueRaw)
    }

    // An upper bound from declared types only. Choices union their possible
    // kinds; siblings intersect them. Unknowns (including cycles) cannot narrow it.
    private func Collect(schema JsonElement, resolve Func[JsonElement, JsonElement?],
                         choice NullableChoice?, active HashSet[JsonElement], opaqueRaw bool) int32 {
        if opaqueRaw && IsRawJson(schema) {
            return All
        }
        if schema.ValueKind == JsonValueKind.False {
            return 0
        }
        if schema.ValueKind != JsonValueKind.Object || !active.Add(schema) {
            return All
        }
        try {
            let type = Field(schema, "type")
            var result = Named(type)
            if type.ValueKind == JsonValueKind.Array {
                result = 0
                for item in type.EnumerateArray() {
                    result = result | Named(item)
                }
            }
            if Field(schema, "$$ref").ValueKind == JsonValueKind.String {
                if let target = resolve(schema) {
                    result = result & Collect(target, resolve, choice, active, opaqueRaw)
                }
            }
            for keyword in []string{"allOf", "anyOf", "oneOf"} {
                let branches = Field(schema, keyword)
                if branches.ValueKind != JsonValueKind.Array {
                    continue
                }
                if let selected = choice {
                    if selected.Site.Equals(schema) && selected.Keyword == keyword {
                        result = result & Collect(selected.Branch, resolve, choice, active, opaqueRaw)
                        continue
                    }
                }
                var allowed = if keyword == "allOf" { All } else { 0 }
                for branch in branches.EnumerateArray() {
                    let part = Collect(branch, resolve, choice, active, opaqueRaw)
                    allowed = if keyword == "allOf" { allowed & part } else { allowed | part }
                }
                result = result & allowed
            }
            return result
        } finally {
            let _ = active.Remove(schema)
        }
    }

    private func Named(type JsonElement) int32 {
        if type.ValueKind != JsonValueKind.String {
            return All
        }
        return switch type.GetString() {
            case "object": Object
            case "array": Array
            case "string": String
            case "boolean": Boolean
            case "integer": Integer
            case "number": Number
            case "null": Null
            default: All
        }
    }
}
