package Galaxy.Tools.SchemaGen

import System.Collections.Generic
import System.IO
import System.Text.Json

internal enum StringLiteralState { Absent, Literal, Conflict, Unsupported }

internal data class StringLiteralResolution(State StringLiteralState, Value string?)

func ResolveStringLiteral(references ApiReferences, node JsonElement, inheritedAnchor JsonElement?) StringLiteralResolution {
    return IntersectStringLiterals(references, [](JsonElement, JsonElement?){(node, inheritedAnchor)})
}

func IntersectStringLiterals(
    references ApiReferences, sites IEnumerable[(JsonElement, JsonElement?)], requireLiteral bool = false
) StringLiteralResolution {
    // Intersect singleton constraints in unconditional refs and allOf only.
    // A literal in one oneOf/anyOf arm does not constrain the whole value or exclude null.
    let pending = Stack[(JsonElement, JsonElement?)](sites)
    let expanded = HashSet[(JsonElement, JsonElement?)]()
    var literal = default(JsonElement)
    var conflict = false
    var unsupported = false
    while pending.TryPop(out let site) {
        var schema = site.Item1
        var inherited = site.Item2
        let aliases = HashSet[(JsonElement, JsonElement?)]()
        while true {
            let anchor = references.UpdateDynamicAnchor(schema, inherited)
            let keyword = ReferenceKeyword(schema)
            if !aliases.Add((schema, anchor)) {
                throw InvalidDataException("Cyclic schema alias '${Text(schema, keyword)}'.")
            }
            if !expanded.Add((schema, anchor)) {
                break
            }
            unsupported = !SupportedLiteralConstraints(schema) || unsupported
            let constant = Field(schema, "const")
            let values = Field(schema, "enum")
            let singleton = if values.ValueKind == JsonValueKind.Array && values.GetArrayLength() == 1 {
                values[0]
            } else { default(JsonElement) }
            for constraint in []JsonElement{constant, singleton} {
                if constraint.ValueKind != JsonValueKind.Undefined {
                    if literal.ValueKind == JsonValueKind.Undefined {
                        literal = constraint
                    } else if !JsonElement.DeepEquals(literal, constraint) {
                        conflict = true
                    }
                }
            }
            let parts = Field(schema, "allOf")
            if parts.ValueKind == JsonValueKind.Array {
                for part in parts.EnumerateArray() {
                    pending.Push((part, anchor))
                }
            }
            if keyword == "" {
                break
            }
            schema = Target(references, schema, keyword, anchor)
            inherited = anchor
        }
    }
    if conflict {
        return StringLiteralResolution(StringLiteralState.Conflict, nil)
    }
    // Schema forms without a string candidate use ordinary DTO inference.
    // A discriminator, unlike an ordinary field, must establish a candidate.
    if unsupported && (requireLiteral || literal.ValueKind == JsonValueKind.String) {
        return StringLiteralResolution(StringLiteralState.Unsupported, nil)
    }
    return if literal.ValueKind == JsonValueKind.String {
        StringLiteralResolution(StringLiteralState.Literal, literal.GetString())
    } else { StringLiteralResolution(StringLiteralState.Absent, nil) }
}

func SupportedLiteralConstraints(schema JsonElement) bool {
    if schema.ValueKind != JsonValueKind.Object {
        return schema.ValueKind is JsonValueKind.True or JsonValueKind.Undefined
    }
    for property in schema.EnumerateObject() {
        let value = property.Value
        let supported = switch property.Name {
            case "const": value.ValueKind == JsonValueKind.String
            case "enum": value.ValueKind == JsonValueKind.Array && value.GetArrayLength() == 1 &&
                         value[0].ValueKind == JsonValueKind.String
            case "type": AcceptsStringLiteralType(value)
            case "allOf" or "$$ref" or "$$recursiveRef" or "$$id" or "$$schema" or "$$anchor" or "$$recursiveAnchor" or
                 "$$defs" or "definitions" or "$$comment" or "title" or "description" or "examples" or "default" or
                 "deprecated" or "readOnly" or "writeOnly" or "x-secret" or "x-stability" or "x-feature": true
            default: false
        }
        if !supported {
            return false
        }
    }
    return true
}

func AcceptsStringLiteralType(type JsonElement) bool {
    if type.ValueKind == JsonValueKind.String {
        return type.GetString() == "string"
    }
    if type.ValueKind != JsonValueKind.Array || type.GetArrayLength() != 2 ||
       type[0].ValueKind != JsonValueKind.String || type[1].ValueKind != JsonValueKind.String {
        return false
    }
    let first = type[0].GetString()
    let second = type[1].GetString()
    return (first == "string" && second == "null") || (first == "null" && second == "string")
}
