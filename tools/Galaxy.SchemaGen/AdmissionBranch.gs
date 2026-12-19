package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Text.Json

internal shared class AdmissionBranch {
    private let DynamicKeywords []string = []string{"$$recursiveRef", "$$dynamicRef", "$$recursiveAnchor", "$$dynamicAnchor"}

    internal func Check(references ApiReferences, errors List[string]) {
        let checkedUnionReferences = HashSet[(JsonElement, JsonElement?)]()
        let invalidReferences = HashSet[JsonElement]()
        for schema in references.SchemaSites() {
            for keyword in []string{"anyOf", "oneOf"} {
                let branches = Field(schema, keyword)
                if branches.ValueKind != JsonValueKind.Array { continue }
                for branch in branches.EnumerateArray() {
                    CheckReferences(branch, nil, references, checkedUnionReferences, invalidReferences, errors, inUnion: true)
                    if HasAnnotation(branch, references, HashSet[JsonElement]()) &&
                       !ExcludesNull(branch, references) {
                        errors.Add("SG028 ${references.PathOf(branch)}: annotate the property, or give each enclosing union branch a non-null type")
                    }
                }
            }
        }
        let active = HashSet[(JsonElement, JsonElement?)]()
        let checked = HashSet[(JsonElement, JsonElement?)]()
        let checkedParamReferences = HashSet[(JsonElement, JsonElement?)]()
        let reportedCycles = HashSet[JsonElement]()
        for (root, path) in references.ContractRoots {
            if path.EndsWith("/params", StringComparison.Ordinal) {
                CheckReferences(root, nil, references, checkedParamReferences, invalidReferences, errors, inUnion: false)
                CheckParamPaths(root, nil, references, active, checked, reportedCycles, checkedUnionReferences, errors)
            }
        }
    }

    private func CheckParamPaths(schema JsonElement, inheritedAnchor JsonElement?, references ApiReferences,
                                active HashSet[(JsonElement, JsonElement?)], checked HashSet[(JsonElement, JsonElement?)],
                                reportedCycles HashSet[JsonElement],
                                checkedUnionReferences HashSet[(JsonElement, JsonElement?)], errors List[string]) {
        if schema.ValueKind != JsonValueKind.Object { return }
        let anchor = references.UpdateDynamicAnchor(schema, inheritedAnchor)
        let site = (schema, anchor)
        if active.Contains(site) {
            if !reportedCycles.Contains(schema) && HasReachableAnnotation(schema, anchor, references, HashSet[(JsonElement, JsonElement?)]()) {
                let _ = reportedCycles.Add(schema)
                errors.Add("SG028 ${references.PathOf(schema)}: admission annotations cannot be reached through a recursive parameter edge")
            }
            return
        }
        if !checked.Add(site) { return }
        let _ = active.Add(site)
        if let target = references.Resolve(schema, Field(schema, "$$ref")) {
            CheckParamPaths(target, anchor, references, active, checked, reportedCycles, checkedUnionReferences, errors)
        }
        if !checkedUnionReferences.Contains((schema, nil)) {
            if let target = references.ResolveRecursive(schema, Field(schema, "$$recursiveRef"), anchor) {
                if HasReachableAnnotation(target, anchor, references, HashSet[(JsonElement, JsonElement?)]()) {
                    errors.Add("SG028 ${references.PathOf(schema)}/$$recursiveRef: admission annotations cannot be reached through a recursive parameter edge")
                }
            }
        }
        for (path, child) in references.SchemaChildren(schema) {
            if path == "/additionalProperties" {
                if HasReachableAnnotation(child, anchor, references, HashSet[(JsonElement, JsonElement?)]()) {
                    errors.Add("SG028 ${references.PathOf(child)}: admission annotations are not supported under additionalProperties")
                }
            } else if IsAppliedChild(path) {
                CheckParamPaths(child, anchor, references, active, checked, reportedCycles, checkedUnionReferences, errors)
            }
        }
        let _ = active.Remove(site)
    }

    private func HasReachableAnnotation(schema JsonElement, inheritedAnchor JsonElement?, references ApiReferences,
                                        seen HashSet[(JsonElement, JsonElement?)]) bool {
        if schema.ValueKind != JsonValueKind.Object { return false }
        let anchor = references.UpdateDynamicAnchor(schema, inheritedAnchor)
        if !seen.Add((schema, anchor)) { return false }
        if IsAnnotated(schema) { return true }
        for keyword in []string{"$$ref", "$$recursiveRef"} {
            if let target = TryTarget(references, schema, keyword, anchor) {
                if HasReachableAnnotation(target, anchor, references, seen) { return true }
            }
        }
        for (path, child) in references.SchemaChildren(schema) {
            if IsAppliedChild(path) && HasReachableAnnotation(child, anchor, references, seen) { return true }
        }
        return false
    }

    private func IsAppliedChild(path string) bool ->
        !path.StartsWith("/$$defs/", StringComparison.Ordinal) && !path.StartsWith("/definitions/", StringComparison.Ordinal)

    private func CheckReferences(schema JsonElement, inheritedAnchor JsonElement?, references ApiReferences,
                                 seen HashSet[(JsonElement, JsonElement?)], invalidReferences HashSet[JsonElement],
                                 errors List[string], inUnion bool) {
        if schema.ValueKind != JsonValueKind.Object { return }
        let anchor = if inUnion { nil } else { references.UpdateDynamicAnchor(schema, inheritedAnchor) }
        if !seen.Add((schema, anchor)) { return }
        if inUnion {
            for keyword in DynamicKeywords {
                if Field(schema, keyword).ValueKind != JsonValueKind.Undefined {
                    errors.Add("SG028 ${references.PathOf(schema)}/$keyword: recursive and dynamic references and anchors are not allowed in union arms")
                }
            }
        }
        let reference = Field(schema, "$$ref")
        if reference.ValueKind == JsonValueKind.String {
            if !reference.GetString()!!.StartsWith("#/", StringComparison.Ordinal) {
                if invalidReferences.Add(schema) {
                    let location = if inUnion { "in union arms" } else { "in parameter admission" }
                    errors.Add("SG028 ${references.PathOf(schema)}/$$ref: use a local fragment reference $location")
                }
            } else if let target = references.Resolve(schema, reference) {
                CheckReferences(target, anchor, references, seen, invalidReferences, errors, inUnion)
            }
        }
        if !inUnion {
            if let target = references.ResolveRecursive(schema, Field(schema, "$$recursiveRef"), anchor) {
                CheckReferences(target, anchor, references, seen, invalidReferences, errors, inUnion)
            }
        }
        for (path, child) in references.SchemaChildren(schema) {
            if inUnion || IsAppliedChild(path) {
                CheckReferences(child, anchor, references, seen, invalidReferences, errors, inUnion)
            }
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
