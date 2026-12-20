package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Text.Json

internal shared class AdmissionBranch {
    private let DynamicKeywords []string = []string{"$$dynamicRef", "$$dynamicAnchor"}

    internal func Check(references ApiReferences, errors List[string]) {
        let checkedUnionReferences = HashSet[JsonElement]()
        for schema in references.SchemaSites() {
            for keyword in []string{"anyOf", "oneOf"} {
                let branches = Field(schema, keyword)
                if branches.ValueKind != JsonValueKind.Array { continue }
                for branch in branches.EnumerateArray() {
                    CheckUnionReferences(branch, references, checkedUnionReferences, errors)
                    if HasAnnotation(branch, references, HashSet[JsonElement]()) &&
                       !ExcludesNull(branch, references) {
                        errors.Add("SG028 ${references.PathOf(branch)}: annotate the property, or give each enclosing union branch a non-null type")
                    }
                }
            }
        }
        let active = HashSet[JsonElement]()
        let checkedCoverage = HashSet[(JsonElement, JsonElement?, bool)]()
        let reportedAnnotations = HashSet[(JsonElement, string)]()
        for (root, path) in references.ContractRoots {
            if path.EndsWith("/params", StringComparison.Ordinal) {
                CheckParamCoverage(root, nil, true, references, active, checkedCoverage, reportedAnnotations, errors)
            }
        }
    }

    private func CheckParamCoverage(schema JsonElement, inheritedAnchor JsonElement?, enforced bool, references ApiReferences,
                                    active HashSet[JsonElement], checked HashSet[(JsonElement, JsonElement?, bool)],
                                    reported HashSet[(JsonElement, string)], errors List[string]) {
        if schema.ValueKind != JsonValueKind.Object { return }
        let anchor = references.UpdateDynamicAnchor(schema, inheritedAnchor)
        // A definition reached on a supported path may also be reached on an unsupported one.
        // The emitter cuts active cycles, so the path through a back edge is unsupported too.
        let covered = enforced && !active.Contains(schema)
        if !checked.Add((schema, anchor, covered)) { return }
        let emitted = HashSet[(string, JsonElement)]()
        if covered {
            let _ = active.Add(schema)
            for edge in AdmissionEdges(schema, references) {
                let _ = emitted.Add((edge.Path, edge.Target))
            }
        } else {
            for keyword in []string{"x-stability", "x-feature"} {
                if Field(schema, keyword).ValueKind != JsonValueKind.Undefined && reported.Add((schema, keyword)) {
                    errors.Add("SG028 ${references.PathOf(schema)}/$keyword: parameter admission does not enforce this annotation on every reachable path")
                }
            }
        }
        for (path, child) in references.SchemaChildren(schema) {
            if IsAppliedChild(path) {
                CheckParamCoverage(child, anchor, emitted.Contains((path, child)), references, active, checked, reported, errors)
            }
        }
        for keyword in []string{"$$ref", "$$recursiveRef"} {
            if let target = TryTarget(references, schema, keyword, anchor) {
                CheckParamCoverage(target, anchor, emitted.Contains(("/$keyword", target)), references, active, checked, reported, errors)
            }
        }
        if covered {
            let _ = active.Remove(schema)
        }
    }

    private func IsAppliedChild(path string) bool ->
        !path.StartsWith("/$$defs/", StringComparison.Ordinal) && !path.StartsWith("/definitions/", StringComparison.Ordinal)

    private func CheckUnionReferences(schema JsonElement, references ApiReferences,
                                      seen HashSet[JsonElement], errors List[string]) {
        if schema.ValueKind != JsonValueKind.Object { return }
        if !seen.Add(schema) { return }
        for keyword in DynamicKeywords {
            if Field(schema, keyword).ValueKind != JsonValueKind.Undefined {
                errors.Add("SG028 ${references.PathOf(schema)}/$keyword: dynamic references and anchors are not allowed in union arms")
            }
        }
        if let target = references.Resolve(schema, Field(schema, "$$ref")) {
            CheckUnionReferences(target, references, seen, errors)
        }
        for (_, child) in references.SchemaChildren(schema) {
            CheckUnionReferences(child, references, seen, errors)
        }
    }

    internal func ExcludesNull(branch JsonElement, references ApiReferences) bool {
        if IsNonNullType(Field(branch, "type")) { return true }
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
        if IsAnnotated(schema) { return true }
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

    private func IsAnnotated(schema JsonElement) bool ->
        Field(schema, "x-stability").ValueKind != JsonValueKind.Undefined ||
        Field(schema, "x-feature").ValueKind != JsonValueKind.Undefined
}
