package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Text.Json

internal shared class AdmissionBranch {
    internal func Check(references ApiReferences, errors List[string]) {
        for schema in references.SchemaSites() {
            for keyword in []string{"anyOf", "oneOf"} {
                let branches = Field(schema, keyword)
                if branches.ValueKind != JsonValueKind.Array { continue }
                for branch in branches.EnumerateArray() {
                    if HasAnnotation(branch, references, HashSet[JsonElement]()) &&
                       Nullability(branch, references) == NullRule.Unspecified {
                        errors.Add("SG028 ${references.PathOf(branch)}: annotate the property or give the branch an explicit type")
                    }
                }
            }
        }
    }

    internal func Nullability(branch JsonElement, references ApiReferences) NullRule {
        if HasComposition(branch) || references.ContainsSchemaId(branch) { return NullRule.Unspecified }
        let own = FromType(Field(branch, "type"))
        let reference = Field(branch, "$$ref")
        if reference.ValueKind == JsonValueKind.Undefined { return own }
        if !reference.GetString()!!.StartsWith("#/$$defs/", StringComparison.Ordinal) { return NullRule.Unspecified }
        if let target = references.Resolve(branch, reference) {
            if !HasComposition(target) && Field(target, "$$ref").ValueKind == JsonValueKind.Undefined &&
               !references.ContainsSchemaId(target) {
                return IntersectNull(own, FromType(Field(target, "type")))
            }
        }
        return NullRule.Unspecified
    }

    private func FromType(type JsonElement) NullRule {
        if type.ValueKind == JsonValueKind.String {
            return if type.GetString() == "null" { NullRule.Only } else { NullRule.Excluded }
        }
        return if type.ValueKind == JsonValueKind.Array { NullChoices(type, true) } else { NullRule.Unspecified }
    }

    private func HasComposition(schema JsonElement) bool {
        for keyword in []string{"not", "anyOf", "oneOf", "allOf", "$$recursiveRef", "$$dynamicRef"} {
            if Field(schema, keyword).ValueKind != JsonValueKind.Undefined { return true }
        }
        return false
    }

    private func HasAnnotation(schema JsonElement, references ApiReferences, seen HashSet[JsonElement]) bool {
        if schema.ValueKind != JsonValueKind.Object || !seen.Add(schema) { return false }
        if Field(schema, "x-stability").ValueKind != JsonValueKind.Undefined ||
           Field(schema, "x-feature").ValueKind != JsonValueKind.Undefined { return true }
        if let target = references.Resolve(schema, Field(schema, "$$ref")) {
            if HasAnnotation(target, references, seen) { return true }
        }
        let bases = Field(schema, "allOf")
        if bases.ValueKind == JsonValueKind.Array {
            for part in bases.EnumerateArray() {
                if HasAnnotation(part, references, seen) { return true }
            }
        }
        return false
    }
}
