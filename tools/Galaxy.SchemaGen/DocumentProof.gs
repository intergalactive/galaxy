package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Linq
import System.Text.Json

internal class DocumentProof {
    private let owner SchemaDiffEngine
    private let file string
    private let baseUses CompatUseSites
    private let candUses CompatUseSites
    private let persisted bool
    private let bumped bool
    private let remoteIncrease (CompatRemoteVersion, CompatRemoteVersion)?

    internal init(owner SchemaDiffEngine, file string, baseUses CompatUseSites, candUses CompatUseSites, persisted bool,
                  bumped bool, remoteIncrease (CompatRemoteVersion, CompatRemoteVersion)?) {
        this.owner = owner
        this.file = file
        this.baseUses = baseUses
        this.candUses = candUses
        this.persisted = persisted
        this.bumped = bumped
        this.remoteIncrease = remoteIncrease
    }

    internal func CompareRoot(before JsonElement, after JsonElement, groups HashSet[string]) {
        for key in groups {
            CompareGroup(Field(before, key), Field(after, key), Path("", key), key)
        }
        if persisted {
            CompareEntries(Field(before, "events"), Field(after, "events"), "/events", false, CompatDirection.Invariant)
        }
        for key in []string{"definitions", "$$defs"} {
            CompareEntries(Field(before, key), Field(after, key), Path("", key), false, CompatDirection.Invariant)
        }
        CompareSchema(before, after, "", false, CompatDirection.Invariant, groups)
    }

    private func CompareGroup(before JsonElement, after JsonElement, path string, group string) {
        if Same(before, after) {
            return
        }
        if before.ValueKind == JsonValueKind.Undefined && IsMethodTree(after) {
            return
        }
        if after.ValueKind == JsonValueKind.Undefined && IsMethodTree(before) {
            if !(bumped && CanRemoveGroup(before)) {
                Reject(if IsMethod(before) { "method-removed" } else { "group-removed" },
                    path, AllMethodsExperimental(before) && !baseUses.HasStableUse(before))
            }
            return
        }
        if before.ValueKind != JsonValueKind.Object || after.ValueKind != JsonValueKind.Object {
            Reject("unproven-change", path, false)
            return
        }
        if IsMethod(before) || IsMethod(after) {
            CompareMethod(before, after, path, group)
            return
        }
        for key in ChangedKeys(before, after) {
            CompareGroup(Field(before, key), Field(after, key), Path(path, key), group)
        }
    }

    private func CompareMethod(before JsonElement, after JsonElement, path string, group string) {
        let wasExperimental = Text(before, "stability") == "experimental"
        let nowExperimental = Text(after, "stability") == "experimental"
        let experimental = wasExperimental && nowExperimental
        for key in ChangedKeys(before, after) {
            let l = Field(before, key)
            let r = Field(after, key)
            let here = Path(path, key)
            if SchemaDiffEngine.IsAnnotation(key) {
                continue
            }
            if key == "stability" && (nowExperimental || (wasExperimental && Text(after, "stability") == "stable")) {
                if !wasExperimental {
                    Reject("stability-lowered", here, false)
                }
                continue
            }
            if key is "params" or "result" {
                if l.ValueKind == JsonValueKind.Undefined || r.ValueKind == JsonValueKind.Undefined {
                    Reject(if key == "params" { "params-changed" } else { "result-changed" }, here,
                        experimental && !baseUses.HasStableUse(l) && !candUses.HasStableUse(r))
                } else {
                    CompareSchema(l, r, here, experimental, SchemaDiffEngine.MethodDirection(group, key))
                }
            } else {
                Reject("unproven-change", here, experimental && !baseUses.HasStableUse(before) && !candUses.HasStableUse(after))
            }
        }
    }

    private func CompareSchema(before JsonElement, after JsonElement, path string, inherited bool, direction CompatDirection,
                               rootGroups HashSet[string]? = nil) {
        if Same(before, after) {
            return
        }
        let experimental = IsExperimental(before, after, inherited)
        let wholeNodeExperimental = experimental && !baseUses.HasStableUse(before) && !candUses.HasStableUse(after)
        if before.ValueKind != JsonValueKind.Object || after.ValueKind != JsonValueKind.Object {
            Reject("unproven-change", path, wholeNodeExperimental)
            return
        }
        let changes = ChangedKeys(before, after).Where(key -> !SchemaDiffEngine.IsAnnotation(key) &&
            (rootGroups == nil || (!rootGroups.Contains(key) && !(persisted && key == "events") &&
                !(key is "definitions" or "$$defs")))).ToArray()
        if changes.Length == 0 {
            return
        }
        if changes.Contains("x-stability", StringComparer.Ordinal) {
            let marker = Field(after, "x-stability")
            if marker.ValueKind != JsonValueKind.Undefined && !(Text(after, "x-stability") is "stable" or "experimental") {
                Reject("unproven-change", Path(path, "x-stability"), false)
            } else if !SchemaDiffEngine.Experimental(before, inherited) && SchemaDiffEngine.Experimental(after, inherited) {
                Reject("stability-lowered", Path(path, "x-stability"), false)
            }
        }
        let structural = changes.Where(key -> key != "x-stability").ToArray()
        if structural.Length == 0 {
            return
        }
        if baseUses.Opaque(before) || candUses.Opaque(after) ||
           SchemaDiffEngine.OpaqueShape(before) || SchemaDiffEngine.OpaqueShape(after) ||
           HasReference(before) || HasReference(after) {
            Reject("unproven-change", Path(path, structural[0]), wholeNodeExperimental)
            return
        }
        let bothDirections = (direction == CompatDirection.Request || UsedInDirection(before, after, CompatDirection.Request)) &&
            (direction == CompatDirection.Response || UsedInDirection(before, after, CompatDirection.Response))
        if bothDirections {
            Reject("unproven-change", Path(path, structural[0]), wholeNodeExperimental)
            return
        }
        let simpleObject = IsSimpleObject(before, rootGroups) && IsSimpleObject(after, rootGroups)
        let simpleScalar = IsSimpleScalar(before) && IsSimpleScalar(after)
        let proofDirection = if UsedInDirection(before, after, CompatDirection.Invariant) {
            CompatDirection.Invariant
        } else { direction }
        for key in structural {
            let l = Field(before, key)
            let r = Field(after, key)
            let here = Path(path, key)
            if key is "definitions" or "$$defs" {
                CompareEntries(l, r, here, experimental, CompatDirection.Invariant)
            } else if key == "properties" && simpleObject {
                CompareProperties(before, after, here, experimental, direction)
            } else if key == "required" && simpleObject {
                CompareRequired(before, after, path, experimental)
            } else if IsRemoteVersionIncrease(before, after, key) {
                continue
            } else if key == "x-extensible-enum" && !persisted &&
                      Text(before, "type") == "string" && Text(after, "type") == "string" &&
                      StringSet(l) != nil && StringSet(r)?.IsSupersetOf(StringSet(l)!!) == true {
                continue
            } else if simpleScalar && proofDirection != CompatDirection.Invariant &&
                      ProvesScalarInclusion(key, if proofDirection == CompatDirection.Request { l } else { r },
                                                  if proofDirection == CompatDirection.Request { r } else { l }) {
                continue
            } else {
                Reject("unproven-change", here, wholeNodeExperimental)
            }
        }
    }

    private func IsRemoteVersionIncrease(before JsonElement, after JsonElement, keyword string) bool {
        if let increase = remoteIncrease {
            let (old, next) = increase
            return old.Keyword == keyword && next.Keyword == keyword && old.Schema.Equals(before) && next.Schema.Equals(after)
        }
        return false
    }

    private func UsedInDirection(before JsonElement, after JsonElement, direction CompatDirection) bool ->
        baseUses.HasDirection(before, direction) || candUses.HasDirection(after, direction)

    private func CompareEntries(before JsonElement, after JsonElement, path string, inherited bool, direction CompatDirection) {
        if Same(before, after) {
            return
        }
        if !IsMap(before) || !IsMap(after) {
            Reject("unproven-change", path, inherited)
            return
        }
        for key in ChangedKeys(before, after) {
            let l = Field(before, key)
            let r = Field(after, key)
            let here = Path(path, key)
            if l.ValueKind == JsonValueKind.Undefined && IsSchema(r) {
                continue
            }
            if r.ValueKind == JsonValueKind.Undefined {
                let experimental = IsExperimental(l, r, inherited) && !baseUses.HasStableUse(l)
                if persisted || !bumped || !owner.WindowElapsed(l) {
                    Reject(if path == "/events" { "event-type-removed" } else { "definition-removed" }, here, experimental)
                }
            } else {
                CompareSchema(l, r, here, inherited, direction)
            }
        }
    }

    private func CompareProperties(before JsonElement, after JsonElement, path string, inherited bool, direction CompatDirection) {
        let left = Field(before, "properties")
        let right = Field(after, "properties")
        if !IsMap(left) || !IsMap(right) {
            Reject("unproven-change", path, inherited)
            return
        }
        let leftKeys = Keys(left).Where(key -> Field(right, key).ValueKind != JsonValueKind.Undefined)
        let rightKeys = Keys(right).Where(key -> Field(left, key).ValueKind != JsonValueKind.Undefined)
        if !leftKeys.SequenceEqual(rightKeys, StringComparer.Ordinal) {
            Reject("property-order-changed", path, IsWholeNodeExperimental(before, after, inherited))
        }
        let wasRequired = StringSet(Field(before, "required")) ?? HashSet[string](StringComparer.Ordinal)
        let nowRequired = StringSet(Field(after, "required")) ?? HashSet[string](StringComparer.Ordinal)
        let extra = Field(before, "additionalProperties")
        let candidateExtra = Field(after, "additionalProperties")
        for key in ChangedKeys(left, right) {
            let l = Field(left, key)
            let r = Field(right, key)
            let here = Path(path, key)
            if l.ValueKind == JsonValueKind.Undefined && IsSchema(r) &&
               !nowRequired.Contains(key) && (extra.ValueKind is JsonValueKind.Undefined or JsonValueKind.True) {
                continue
            }
            let experimental = IsExperimental(l, r, inherited)
            if r.ValueKind == JsonValueKind.Undefined {
                let eligible = owner.WindowElapsed(l) && (if persisted {
                    !wasRequired.Contains(key) && AcceptsRemainingField(candidateExtra, l)
                } else { bumped })
                if !eligible {
                    Reject(if persisted && wasRequired.Contains(key) { "required-persisted-field-removed" } else { "field-removed" },
                        here, experimental && !baseUses.HasStableUse(l))
                }
            } else if l.ValueKind == JsonValueKind.Undefined {
                // Explicit properties take precedence over additionalProperties.
                // Pattern-bearing objects are opaque and check both whole nodes.
                Reject("unproven-change", here, experimental && !candUses.HasStableUse(r) &&
                    !baseUses.HasStableUse(extra) && !candUses.HasStableUse(candidateExtra))
            } else {
                CompareSchema(l, r, here, inherited, direction)
            }
        }
    }

    private func AcceptsRemainingField(extra JsonElement, field JsonElement) bool ->
        (extra.ValueKind is JsonValueKind.Undefined or JsonValueKind.True) ||
        (extra.ValueKind == JsonValueKind.Object && (extra.GetPropertyCount() == 0 || SameWireShape(field, extra)))

    private func CompareRequired(before JsonElement, after JsonElement, path string, inherited bool) {
        let left = StringSet(Field(before, "required")) ?? HashSet[string](StringComparer.Ordinal)
        let right = StringSet(Field(after, "required")) ?? HashSet[string](StringComparer.Ordinal)
        let oldFields = Field(before, "properties")
        let newFields = Field(after, "properties")
        for key in right.Where(key -> !left.Contains(key)) {
            Reject("field-made-required", Path(Path(path, "properties"), key),
                inherited && RequiredRuleIsExperimental(before, after, key, inherited))
        }
        let claimed = HashSet[string](StringComparer.Ordinal)
        for key in left.Where(key -> !right.Contains(key)).Order(StringComparer.Ordinal) {
            let old = Field(oldFields, key)
            let retained = Field(newFields, key)
            let experimental = RequiredRuleIsExperimental(before, after, key, inherited)
            if persisted && IsDualWrite(old, retained, oldFields, newFields, right, claimed) {
                continue
            }
            if !persisted && bumped && Field(newFields, key).ValueKind == JsonValueKind.Undefined && owner.WindowElapsed(old) {
                continue
            }
            Reject(if persisted { "required-persisted-field-removed" } else { "field-made-optional" },
                Path(Path(path, "properties"), key), experimental)
        }
    }

    private func RequiredRuleIsExperimental(before JsonElement, after JsonElement, key string, inherited bool) bool {
        let l = DirectPropertyRule(before, key)
        let r = DirectPropertyRule(after, key)
        if l.ValueKind == JsonValueKind.Undefined && r.ValueKind == JsonValueKind.Undefined {
            return inherited
        }
        return IsWholeNodeExperimental(l, r, inherited)
    }

    // Pattern-bearing objects are opaque: CompareSchema protects all their
    // pattern and extra-property rules in both revisions without guessing matches.
    private func DirectPropertyRule(node JsonElement, key string) JsonElement {
        let property = Field(Field(node, "properties"), key)
        return if property.ValueKind == JsonValueKind.Undefined { Field(node, "additionalProperties") } else { property }
    }

    private func IsDualWrite(old JsonElement, retained JsonElement, oldFields JsonElement, newFields JsonElement,
                             required HashSet[string], claimed HashSet[string]) bool {
        if Field(retained, "deprecated").ValueKind != JsonValueKind.True ||
           !SameWireShape(old, retained) || newFields.ValueKind != JsonValueKind.Object {
            return false
        }
        let explicitTarget = Text(retained, "x-replaced-by")
        let matches = newFields.EnumerateObject().Where(entry ->
            (explicitTarget == "" || explicitTarget == entry.Name) && !required.Contains(entry.Name) &&
            !claimed.Contains(entry.Name) && Field(oldFields, entry.Name).ValueKind == JsonValueKind.Undefined &&
            SameWireShape(old, entry.Value)).ToArray()
        return matches.Length == 1 && claimed.Add(matches[0].Name)
    }

    private func SameWireShape(before JsonElement, after JsonElement) bool {
        // A rename must not depend on scope-sensitive aliases, compositions, or unproved equivalences.
        if before.ValueKind != JsonValueKind.Object || after.ValueKind != JsonValueKind.Object ||
           !DirectShape(before) || !DirectShape(after) {
            return false
        }
        return ChangedKeys(before, after).All(key -> SchemaDiffEngine.IsAnnotation(key))
    }

    private func DirectShape(node JsonElement) bool {
        if node.ValueKind != JsonValueKind.Object {
            return false
        }
        return node.EnumerateObject().All(entry -> {
            if entry.Name == "properties" && entry.Value.ValueKind == JsonValueKind.Object {
                return entry.Value.EnumerateObject().All(p -> DirectShape(p.Value))
            }
            return IsScalarKeyword(entry.Name) || SchemaDiffEngine.IsAnnotation(entry.Name) ||
                (entry.Name is "required" or "additionalProperties") &&
                entry.Value.ValueKind != JsonValueKind.Object
        })
    }

    private func IsExperimental(before JsonElement, after JsonElement, inherited bool) bool ->
        !baseUses.Stable(before) && !candUses.Stable(after) &&
        (before.ValueKind == JsonValueKind.Undefined || SchemaDiffEngine.Experimental(before, inherited)) &&
        (after.ValueKind == JsonValueKind.Undefined || SchemaDiffEngine.Experimental(after, inherited))

    private func IsWholeNodeExperimental(before JsonElement, after JsonElement, inherited bool) bool ->
        IsExperimental(before, after, inherited) && !baseUses.HasStableUse(before) && !candUses.HasStableUse(after)

    private func Reject(kind string, path string, experimental bool) {
        owner.Report(kind, file, path, experimental, persisted, "Change is not proven backward-compatible.")
    }

    private func CanRemoveGroup(node JsonElement) bool ->
        if IsMethod(node) { owner.WindowElapsed(node) } else { node.EnumerateObject().All(p -> CanRemoveGroup(p.Value)) }

    shared {
        private func Same(l JsonElement, r JsonElement) bool -> SchemaDiffEngine.Same(l, r)
        private func Path(parent string, key string) string -> "$parent/${SchemaRules.Escape(key)}"
        private func IsSchema(node JsonElement) bool -> node.ValueKind == JsonValueKind.Object || SchemaRules.IsBoolean(node)
        private func IsMap(node JsonElement) bool -> node.ValueKind is JsonValueKind.Object or JsonValueKind.Undefined
        private func IsMethod(node JsonElement) bool -> Text(node, "rpcMethod") != ""
        private func IsMethodTree(node JsonElement) bool ->
            node.ValueKind == JsonValueKind.Object && (IsMethod(node) || node.EnumerateObject().All(p -> IsMethodTree(p.Value)))
        private func AllMethodsExperimental(node JsonElement) bool ->
            if IsMethod(node) { Text(node, "stability") == "experimental" } else {
                node.GetPropertyCount() > 0 && node.EnumerateObject().All(p -> AllMethodsExperimental(p.Value))
            }
        private func HasReference(node JsonElement) bool -> node.EnumerateObject().Any(p -> SchemaDiffEngine.IsRef(p.Name))
        private func Keys(node JsonElement) []string ->
            if node.ValueKind == JsonValueKind.Object {
                node.EnumerateObject().Select(p -> p.Name).ToArray()
            } else { Array.Empty[string]() }
        private func ChangedKeys(l JsonElement, r JsonElement) []string ->
            Keys(l).Union(Keys(r), StringComparer.Ordinal).Where(key -> !Same(Field(l, key), Field(r, key)))
                .Order(StringComparer.Ordinal).ToArray()

        private func IsSimpleObject(node JsonElement, rootGroups HashSet[string]?) bool {
            let type = Field(node, "type")
            let types = StringSet(type)
            let objectShape = Text(node, "type") == "object" || (types != nil && types.Contains("object") &&
                types.All(t -> t is "object" or "null")) || (rootGroups != nil && type.ValueKind == JsonValueKind.Undefined)
            let required = Field(node, "required")
            return objectShape && (required.ValueKind == JsonValueKind.Undefined || StringSet(required) != nil) &&
                node.EnumerateObject().All(p -> SchemaDiffEngine.IsAnnotation(p.Name) ||
                    (p.Name is "type" or "properties" or "required" or "additionalProperties" or "definitions" or "$$defs" or
                        "x-stability" or "$$schema" or "$$id" or "$$anchor") ||
                    (rootGroups != nil && (rootGroups.Contains(p.Name) || p.Name == "events")))
        }

        private func IsScalarKeyword(key string) bool ->
            key is "type" or "enum" or "minimum" or "maximum" or "exclusiveMinimum" or "exclusiveMaximum" or "minLength" or "maxLength" or "format"

        private func IsSimpleScalar(node JsonElement) bool {
            let types = ScalarTypes(Field(node, "type"))
            return types != nil && node.EnumerateObject().All(p -> SchemaDiffEngine.IsAnnotation(p.Name) ||
                IsScalarKeyword(p.Name) || p.Name == "x-stability")
        }

        private func ScalarTypes(node JsonElement) HashSet[string]? {
            let types = if node.ValueKind == JsonValueKind.String {
                HashSet[string](StringComparer.Ordinal){node.GetString()!!}
            } else { StringSet(node) }
            if types == nil || types.Count == 0 || !types.All(t -> t is "null" or "string" or "boolean" or "number" or "integer") {
                return nil
            }
            return types
        }

        private func StringSet(node JsonElement) HashSet[string]? {
            if node.ValueKind != JsonValueKind.Array {
                return nil
            }
            let result = HashSet[string](StringComparer.Ordinal)
            for entry in node.EnumerateArray() {
                if entry.ValueKind != JsonValueKind.String || !result.Add(entry.GetString()!!) {
                    return nil
                }
            }
            return result
        }

        private func ProvesScalarInclusion(key string, narrower JsonElement, wider JsonElement) bool {
            if key == "type" {
                let a = ScalarTypes(narrower)
                let b = ScalarTypes(wider)
                return a != nil && b != nil && a.IsSubsetOf(b)
            }
            if key == "enum" {
                if narrower.ValueKind != JsonValueKind.Array {
                    return false
                }
                let items = narrower.EnumerateArray().ToArray()
                let scalar = items.Length > 0 && items.All(v -> v.ValueKind is JsonValueKind.String or
                    JsonValueKind.Number or JsonValueKind.True or JsonValueKind.False or JsonValueKind.Null)
                return scalar && (wider.ValueKind == JsonValueKind.Undefined ||
                    (wider.ValueKind == JsonValueKind.Array && items.All(v -> wider.EnumerateArray().Any(w -> Same(v, w)))))
            }
            let lower = key is "minimum" or "exclusiveMinimum" or "minLength"
            let upper = key is "maximum" or "exclusiveMaximum" or "maxLength"
            if !lower && !upper {
                return false
            }
            if narrower.ValueKind != JsonValueKind.Number || !narrower.TryGetInt64(out let aBound) {
                return false
            }
            return wider.ValueKind == JsonValueKind.Undefined ||
                (wider.ValueKind == JsonValueKind.Number && wider.TryGetInt64(out let bBound) &&
                    (if lower { aBound >= bBound } else { aBound <= bBound }))
        }
    }
}
