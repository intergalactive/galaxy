package Galaxy.Tools.SchemaGen

import System.Collections.Generic
import System.IO
import System.Text.Json

internal enum StringLiteralState { Absent, Literal, Conflict }

internal data class StringLiteralResolution(State StringLiteralState, Value string?)

func ResolveStringLiteral(references ApiReferences, node JsonElement, inheritedAnchor JsonElement?) StringLiteralResolution {
    // Intersect singleton constraints in unconditional refs and allOf only.
    // A literal in one oneOf/anyOf arm does not constrain the whole value or exclude null.
    let pending = Stack[(JsonElement, JsonElement?)]()
    let expanded = HashSet[(JsonElement, JsonElement?)]()
    var literal = default(JsonElement)
    var conflict = false
    pending.Push((node, inheritedAnchor))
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
    return if literal.ValueKind == JsonValueKind.String {
        StringLiteralResolution(StringLiteralState.Literal, literal.GetString())
    } else { StringLiteralResolution(StringLiteralState.Absent, nil) }
}
