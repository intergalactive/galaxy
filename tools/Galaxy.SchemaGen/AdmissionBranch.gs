package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Text.Json

internal shared class AdmissionBranch {
    private let DynamicKeywords []string = []string{"$$recursiveRef", "$$dynamicRef", "$$recursiveAnchor", "$$dynamicAnchor"}

    internal func Check(references ApiReferences, errors List[string]) {
        let checkedReferences = HashSet[JsonElement]()
        for schema in references.SchemaSites() {
            for keyword in []string{"anyOf", "oneOf"} {
                let branches = Field(schema, keyword)
                if branches.ValueKind != JsonValueKind.Array { continue }
                for branch in branches.EnumerateArray() {
                    CheckReferences(branch, references, checkedReferences, errors)
                    if HasAnnotation(branch, references, HashSet[JsonElement]()) &&
                       !ExcludesNull(branch, references) {
                        errors.Add("SG028 ${references.PathOf(branch)}: annotate the property, or give each enclosing union branch a non-null type")
                    }
                }
            }
        }
    }

    private func CheckReferences(schema JsonElement, references ApiReferences, seen HashSet[JsonElement], errors List[string]) {
        if schema.ValueKind != JsonValueKind.Object || !seen.Add(schema) { return }
        for keyword in DynamicKeywords {
            if Field(schema, keyword).ValueKind != JsonValueKind.Undefined {
                errors.Add("SG028 ${references.PathOf(schema)}/$keyword: recursive and dynamic references and anchors are not allowed in union arms")
            }
        }
        let reference = Field(schema, "$$ref")
        if reference.ValueKind == JsonValueKind.String {
            if !reference.GetString()!!.StartsWith("#/", StringComparison.Ordinal) {
                errors.Add("SG028 ${references.PathOf(schema)}/$$ref: use a local fragment reference in union arms")
            } else if let target = references.Resolve(schema, reference) {
                CheckReferences(target, references, seen, errors)
            }
        }
        for (_, child) in references.SchemaChildren(schema) {
            CheckReferences(child, references, seen, errors)
        }
    }

    internal func ExcludesNull(branch JsonElement, references ApiReferences) bool {
        if IsNonNullType(Field(branch, "type")) { return true }
        if !Text(branch, "$$ref").StartsWith("#/$$defs/", StringComparison.Ordinal) { return false }
        if let target = references.Resolve(branch, Field(branch, "$$ref")) {
            return IsNonNullType(Field(target, "type"))
        }
        return false
    }

    private func IsNonNullType(type JsonElement) bool {
        if type.ValueKind == JsonValueKind.String {
            return type.GetString() != "null"
        }
        return type.ValueKind == JsonValueKind.Array && NullChoices(type, true) == NullRule.Excluded
    }

    private func HasAnnotation(schema JsonElement, references ApiReferences, seen HashSet[JsonElement]) bool {
        if schema.ValueKind != JsonValueKind.Object || !seen.Add(schema) { return false }
        if Field(schema, "x-stability").ValueKind != JsonValueKind.Undefined ||
           Field(schema, "x-feature").ValueKind != JsonValueKind.Undefined { return true }
        if let target = references.Resolve(schema, Field(schema, "$$ref")) {
            if HasAnnotation(target, references, seen) { return true }
        }
        for keyword in []string{"allOf", "anyOf", "oneOf"} {
            let parts = Field(schema, keyword)
            if parts.ValueKind == JsonValueKind.Array {
                for part in parts.EnumerateArray() {
                    if HasAnnotation(part, references, seen) { return true }
                }
            }
        }
        return false
    }
}
