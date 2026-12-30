package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Linq
import System.Text.Json

internal enum AdditivePath { Ordinary, EventChoice, CompositionReference, CompositionTarget }

internal class CompatUseSites {
    private class AdditionConstraints {
        internal let Required HashSet[string] = HashSet[string](StringComparer.Ordinal)
        internal var Opaque bool

        internal func Include(ancestors AdditionConstraints?, inheritRequired bool = true) bool {
            if ancestors == nil { return false }
            let count = Required.Count
            let wasOpaque = Opaque
            if inheritRequired { Required.UnionWith(ancestors.Required) }
            Opaque = Opaque || ancestors.Opaque
            return count != Required.Count || wasOpaque != Opaque
        }
    }

    private let index CompatSchemaIndex
    private let stable HashSet[JsonElement] = HashSet[JsonElement]()
    private let opaque HashSet[JsonElement] = HashSet[JsonElement]()
    // A supported composition relaxes only the additive proof, not stability or other edits.
    private let opaqueForAdditions HashSet[JsonElement] = HashSet[JsonElement]()
    private let protectedKeys Dictionary[JsonElement, HashSet[string]] = Dictionary[JsonElement, HashSet[string]]()
    private let directions HashSet[(JsonElement, CompatDirection)] = HashSet[(JsonElement, CompatDirection)]()
    private let seen Dictionary[(JsonElement, bool, bool, bool, (CompatDirection, AdditivePath)), AdditionConstraints] =
        Dictionary[(JsonElement, bool, bool, bool, (CompatDirection, AdditivePath)), AdditionConstraints]()
    private let eventUnions HashSet[JsonElement] = HashSet[JsonElement]()
    private let referenceEventUnions HashSet[JsonElement] = HashSet[JsonElement]()
    private let restrictive HashSet[JsonElement] = HashSet[JsonElement]()
    private let polarityVisits HashSet[(JsonElement, bool)] = HashSet[(JsonElement, bool)]()

    shared {
        private let referenceKeywords []string = []string{"$$ref", "$$recursiveRef"}
        // Widening a subschema under these keywords can only widen the enclosing schema.
        private let monotoneKeywords HashSet[string] = HashSet[string](StringComparer.Ordinal){
            "properties", "patternProperties", "additionalProperties", "propertyNames", "dependentSchemas", "dependencies",
            "items", "prefixItems", "additionalItems", "unevaluatedItems", "unevaluatedProperties", "allOf", "anyOf",
            "then", "else"
        }
    }

    internal init(index CompatSchemaIndex) {
        this.index = index
    }

    internal func Stable(node JsonElement) bool -> stable.Contains(node)
    internal func Opaque(node JsonElement) bool -> opaque.Contains(node)
    internal func HasDisjointEventRecords(node JsonElement) bool -> referenceEventUnions.Contains(node)
    internal func PermitsAddition(node JsonElement, key string) bool ->
        !opaqueForAdditions.Contains(node) && (!protectedKeys.TryGetValue(node, out let keys) || !keys.Contains(key))
    internal func HasDirection(node JsonElement, direction CompatDirection) bool -> directions.Contains((node, direction))
    internal func Persisted(node JsonElement) bool -> HasDirection(node, CompatDirection.Persisted)
    internal func HasPersistedUse(node JsonElement) bool ->
        Persisted(node) ||
        (node.ValueKind == JsonValueKind.Object && node.EnumerateObject().Any(p -> HasPersistedUse(p.Value))) ||
        (node.ValueKind == JsonValueKind.Array && node.EnumerateArray().Any(p -> HasPersistedUse(p)))
    internal func IsReferenced(node JsonElement) bool ->
        index.IsReferenceTarget(node) || HasDirection(node, CompatDirection.Invariant)
    internal func Resolve(node JsonElement, keyword string) JsonElement? -> index.Resolve(node, keyword)
    internal func IsSchemaSite(node JsonElement) bool -> index.IsSchemaSite(node)
    internal func HasReferenceInto(node JsonElement, positionalOnly bool = false) bool ->
        index.HasReferenceInto(node, positionalOnly)
    internal func HasStableUse(node JsonElement) bool -> HasStableUse(node, HashSet[JsonElement]())
    // A use where widening this node can reject an instance the enclosing schema accepted.
    internal func HasRestrictiveUse(node JsonElement) bool -> restrictive.Contains(node)

    internal func RegisterEventUnion(node JsonElement) {
        if DocumentProof.TaggedBranches(node) != nil {
            let _ = eventUnions.Add(node)
        }
        if HasDisjointRecordReferences(node) { let _ = referenceEventUnions.Add(node) }
    }

    private func HasStableUse(node JsonElement, visited HashSet[JsonElement]) bool {
        if !visited.Add(node) {
            return false
        }
        if Stable(node) {
            return true
        }
        if node.ValueKind == JsonValueKind.Object {
            for keyword in referenceKeywords {
                if let target = index.Resolve(node, keyword) {
                    if HasStableUse(target, visited) {
                        return true
                    }
                }
            }
            return node.EnumerateObject().Any(p -> HasStableUse(p.Value, visited))
        }
        return node.ValueKind == JsonValueKind.Array && node.EnumerateArray().Any(p -> HasStableUse(p, visited))
    }

    internal func AddDeclarationUses(node JsonElement) {
        if node.ValueKind == JsonValueKind.Array {
            for entry in node.EnumerateArray() {
                AddDeclarationUses(entry)
            }
        } else if node.ValueKind == JsonValueKind.Object {
            for entry in node.EnumerateObject() {
                if (entry.Name is "definitions" or "$$defs") && index.IsSchemaSite(node) &&
                   entry.Value.ValueKind == JsonValueKind.Object {
                    for declaration in entry.Value.EnumerateObject() {
                        // Only a referenced event record declares its own stability, as an inline arm does.
                        let experimental = EventRecord(declaration.Value) && DocumentProof.ExperimentalEvent(declaration.Value)
                        AddRoot(declaration.Value, experimental, CompatDirection.Invariant)
                    }
                }
                AddDeclarationUses(entry.Value)
            }
        }
    }

    internal func AddRoot(node JsonElement, experimental bool, direction CompatDirection, excluded HashSet[string]? = nil) {
        Walk(node, experimental, false, false, direction, AdditivePath.Ordinary, nil, excluded)
        WalkPolarity(node, false, excluded)
    }

    private func WalkPolarity(node JsonElement, narrowing bool, excluded HashSet[string]? = nil) {
        if (node.ValueKind != JsonValueKind.Object && !SchemaRules.IsBoolean(node)) || !polarityVisits.Add((node, narrowing)) {
            return
        }
        if narrowing { let _ = restrictive.Add(node) }
        if node.ValueKind != JsonValueKind.Object { return }
        // An unevaluated* keyword reads the annotations of every sibling and its in-place subschemas,
        // so an equivalent or wider sibling can still leave fewer locations evaluated.
        let feedsUnevaluated = node.EnumerateObject().Any(field -> IsUnevaluated(field.Name))
        for keyword in referenceKeywords {
            if let target = index.Resolve(node, keyword) { WalkPolarity(target, narrowing || feedsUnevaluated) }
        }
        if let publicItems = index.Resolve(node, "x-public-items") { WalkPolarity(publicItems, narrowing) }
        for field in node.EnumerateObject() {
            if (field.Name is "definitions" or "$$defs") || excluded?.Contains(field.Name) == true { continue }
            WalkPolarityChildren(field.Value, narrowing || !PreservesPolarity(node, field.Name) ||
                (feedsUnevaluated && !IsUnevaluated(field.Name)))
        }
    }

    private func IsUnevaluated(keyword string) bool -> keyword is "unevaluatedProperties" or "unevaluatedItems"

    // `not` and `if` invert or select on their result, a bounded `contains` counts matches, and
    // overlapping `oneOf` arms reject values matching more than one. Unknown applicators stay restrictive.
    private func PreservesPolarity(node JsonElement, keyword string) bool ->
        monotoneKeywords.Contains(keyword) ||
        (keyword == "contains" && Field(node, "maxContains").ValueKind == JsonValueKind.Undefined) ||
        (keyword == "oneOf" && HasDisjointChoices(node))

    private func WalkPolarityChildren(value JsonElement, narrowing bool) {
        if index.IsSchemaSite(value) {
            WalkPolarity(value, narrowing)
        } else if value.ValueKind == JsonValueKind.Object {
            for entry in value.EnumerateObject() { WalkPolarityChildren(entry.Value, narrowing) }
        } else if value.ValueKind == JsonValueKind.Array {
            for item in value.EnumerateArray() { WalkPolarityChildren(item, narrowing) }
        }
    }

    // Distinct required string tags on object-only arms let at most one arm match, so `oneOf` behaves like `anyOf`.
    // `required` and `properties` ignore non-objects, so every arm must also reject them.
    private func HasDisjointChoices(node JsonElement) bool {
        let arms = Field(node, "oneOf")
        if arms.ValueKind != JsonValueKind.Array { return false }
        if arms.GetArrayLength() <= 1 { return true }
        let resolved = arms.EnumerateArray().Select(arm -> ResolvePlainReferences(arm)).ToArray()
        if Text(node, "type") != "object" && !resolved.All(arm -> Text(arm, "type") == "object") { return false }
        let first = Field(resolved[0], "properties")
        if first.ValueKind != JsonValueKind.Object { return false }
        return first.EnumerateObject().Any(candidate -> {
            let tags = HashSet[string](StringComparer.Ordinal)
            return resolved.All(arm -> {
                let tag = Field(Field(Field(arm, "properties"), candidate.Name), "const")
                return tag.ValueKind == JsonValueKind.String && tags.Add(tag.GetString()!!) &&
                    (Requires(node, candidate.Name) || Requires(arm, candidate.Name) ||
                     Members(arm).Any(member -> Requires(member, candidate.Name)))
            })
        })
    }

    private func ResolvePlainReferences(node JsonElement) JsonElement {
        let visited = HashSet[JsonElement]()
        var target = node
        while PlainReference(target) && visited.Add(target) {
            if let resolved = index.Resolve(target, "$$ref") { target = resolved } else { break }
        }
        return target
    }

    private func Members(node JsonElement) IEnumerable[JsonElement] {
        let allOf = Field(node, "allOf")
        return if allOf.ValueKind == JsonValueKind.Array {
            allOf.EnumerateArray().Select(member -> ResolvePlainReferences(member)).ToArray()
        } else { Array.Empty[JsonElement]() }
    }

    private func Requires(node JsonElement, name string) bool {
        let required = Field(node, "required")
        return required.ValueKind == JsonValueKind.Array &&
            required.EnumerateArray().Any(entry -> entry.ValueKind == JsonValueKind.String && entry.GetString() == name)
    }

    private func Walk(node JsonElement, experimental bool, referenced bool, underOpaque bool, direction CompatDirection,
                      additive AdditivePath, ancestors AdditionConstraints?, excluded HashSet[string]? = nil,
                      inheritRequired bool = true) {
        if node.ValueKind != JsonValueKind.Object && !SchemaRules.IsBoolean(node) { return }
        let visit = (node, experimental, referenced, underOpaque, (direction, additive))
        let constraints = if seen.TryGetValue(visit, out let previous) {
            // Revisit recursive or shared references only when their restrictions grow.
            if !previous.Include(ancestors, inheritRequired) { return }
            previous
        } else {
            let current = AdditionConstraints()
            let _ = current.Include(ancestors, inheritRequired)
            AddRequiredKeys(current.Required, node)
            current.Opaque = current.Opaque || Field(node, "const").ValueKind != JsonValueKind.Undefined ||
                Field(node, "enum").ValueKind != JsonValueKind.Undefined
            seen.Add(visit, current)
            current
        }
        if constraints.Required.Count != 0 { ProtectedKeys(node).UnionWith(constraints.Required) }
        if constraints.Opaque { let _ = opaqueForAdditions.Add(node) }
        let declared = Text(node, "x-stability")
        let isExperimental = if referenced || underOpaque {
            // A target or opaque arm cannot relax an incoming stable use.
            experimental && declared != "stable"
        } else {
            SchemaDiffEngine.Experimental(node, experimental)
        }
        let persisted = direction == CompatDirection.Persisted
        // A registered event union is reached either as a persisted root or through a reference from persisted
        // data, such as a durable record's `data`. Only the root use may skip arms pinned `ephemeral: true`.
        let skipsPinned = persisted && !referenced
        if !persisted && (declared == "stable" || ((referenced || underOpaque) && !isExperimental)) {
            let _ = stable.Add(node)
        }
        if referenced {
            if underOpaque {
                let _ = opaque.Add(node)
                if additive != AdditivePath.CompositionTarget { let _ = opaqueForAdditions.Add(node) }
            }
            let _ = directions.Add((node, direction))
        }
        if node.ValueKind != JsonValueKind.Object {
            return
        }
        let opaqueShape = underOpaque || SchemaDiffEngine.OpaqueShape(node, ignoreConditions: VersionedEventArray(node) != nil)
        let members = if !underOpaque || additive == AdditivePath.EventChoice { OpenMembers(node) } else { nil }
        for keyword in referenceKeywords {
            if let target = index.Resolve(node, keyword) {
                let path = if keyword == "$$ref" && PlainReference(node) {
                    if additive == AdditivePath.CompositionReference { AdditivePath.CompositionTarget }
                    else if additive == AdditivePath.EventChoice { AdditivePath.EventChoice }
                    else { AdditivePath.Ordinary }
                } else { AdditivePath.Ordinary }
                Walk(target, isExperimental, true, opaqueShape || SchemaDiffEngine.HasReferenceSiblings(node), direction, path, constraints)
            }
            if let publicItems = index.Resolve(node, "x-public-items") {
                Walk(publicItems, isExperimental, true, opaqueShape, CompatDirection.Request, AdditivePath.Ordinary,
                    constraints, inheritRequired: false)
            }
        }
        for field in node.EnumerateObject() {
            if (field.Name is "definitions" or "$$defs") || excluded?.Contains(field.Name) == true {
                continue
            }
            if field.Name == "oneOf" && eventUnions.Contains(node) &&
               (persisted || (!referenced && !underOpaque && declared != "stable")) &&
               !node.EnumerateObject().Any(p -> SchemaDiffEngine.IsRef(p.Name)) &&
               !SchemaDiffEngine.OpaqueShape(node, ignoreOneOf: true) {
                // The event proof understands this discriminator; all other choices remain opaque.
                let branchConstraints = if HasEnclosingPropertyRules(node) {
                    let restricted = AdditionConstraints()
                    let _ = restricted.Include(constraints)
                    restricted.Opaque = true
                    restricted
                } else { constraints }
                for branch in field.Value.EnumerateArray() {
                    if !skipsPinned || !DocumentProof.DirectlyPinned(branch) {
                        Walk(branch, DocumentProof.ExperimentalEvent(branch), referenced, underOpaque, direction,
                            AdditivePath.Ordinary, branchConstraints)
                    }
                }
            } else if field.Name == "properties" && field.Value.ValueKind == JsonValueKind.Object {
                for property in field.Value.EnumerateObject() {
                    let path = if members != nil && members.All(member -> Unconstrained(Field(Field(member, "properties"), property.Name))) {
                        AdditivePath.CompositionReference
                    } else { AdditivePath.Ordinary }
                    Walk(property.Value, isExperimental, referenced, opaqueShape, direction, path, constraints, inheritRequired: false)
                }
            } else if field.Name == "oneOf" && !underOpaque && referenceEventUnions.Contains(node) {
                // Disjoint, required tags fix the choice before a payload is validated.
                for arm in field.Value.EnumerateArray() {
                    // Like an inline arm, a referenced record keeps its own event stability and is not persisted when pinned.
                    let record = index.Resolve(arm, "$$ref") ?? arm
                    if !skipsPinned || !DocumentProof.DirectlyPinned(record) {
                        let experimental = if referenced || declared == "stable" { isExperimental } else {
                            DocumentProof.ExperimentalEvent(record)
                        }
                        Walk(arm, experimental, referenced, true, direction, AdditivePath.EventChoice, constraints)
                    }
                }
            } else if field.Name == "items" && !opaqueShape && !constraints.Opaque &&
                      IsPlainEventArray(node, field.Value) {
                Walk(field.Value, isExperimental, referenced, false, direction, AdditivePath.Ordinary,
                    constraints, inheritRequired: false)
            } else if field.Name == "allOf" && members != nil {
                var i = 0
                for arm in field.Value.EnumerateArray() {
                    if PlainReference(arm) {
                        let target = members[i]
                        ProtectKeys(target, node)
                        for peer in members {
                            if !peer.Equals(target) { ProtectKeys(target, peer) }
                        }
                        Walk(arm, isExperimental, referenced, true, direction, AdditivePath.CompositionReference, constraints)
                    } else {
                        WalkChildren(arm, isExperimental, referenced, direction, constraints)
                    }
                    i++
                }
            } else {
                WalkChildren(field.Value, isExperimental, referenced, direction, constraints)
            }
        }
    }

    private func EventRecord(node JsonElement) bool ->
        referenceEventUnions.Any(union -> Field(union, "oneOf").EnumerateArray().Any(arm ->
            index.Resolve(arm, "$$ref") is JsonElement record && record.Equals(node)))

    private func HasEnclosingPropertyRules(node JsonElement) bool ->
        node.EnumerateObject().Any(entry -> entry.Name is "properties" or "additionalProperties" or "patternProperties" or
            "propertyNames" or "unevaluatedProperties" or "dependencies" or "dependentRequired" or "dependentSchemas" or
            "minProperties" or "maxProperties")

    private func IsPlainEventArray(node JsonElement, items JsonElement) bool {
        if Text(node, "type") != "array" || !PlainReference(items) ||
           !node.EnumerateObject().All(entry -> entry.Name is ("type" or "items") || SchemaDiffEngine.IsAnnotation(entry.Name)) {
            return false
        }
        return if let target = index.Resolve(items, "$$ref") { referenceEventUnions.Contains(target) } else { false }
    }

    private func OpenScope(node JsonElement, applicator string) bool {
        let extra = Field(node, "additionalProperties").ValueKind
        let type = Field(node, "type")
        return node.ValueKind == JsonValueKind.Object &&
            (type.ValueKind == JsonValueKind.Undefined || Text(node, "type") == "object") &&
            (extra is JsonValueKind.Undefined or JsonValueKind.True) &&
            node.EnumerateObject().All(entry -> entry.Name == applicator || SchemaDiffEngine.IsAnnotation(entry.Name) ||
                entry.Name is "type" or "properties" or "required" or "additionalProperties" or "stability" or "visibility" or "x-stability")
    }

    private func OpenMembers(node JsonElement) List[JsonElement]? {
        let allOf = Field(node, "allOf")
        if allOf.ValueKind != JsonValueKind.Array || !OpenScope(node, "allOf") { return nil }
        let members = List[JsonElement]()
        for arm in allOf.EnumerateArray() {
            let member = if PlainReference(arm) { index.Resolve(arm, "$$ref") ?? default(JsonElement) } else { arm }
            if member.ValueKind != JsonValueKind.True && !OpenScope(member, "") { return nil }
            members.Add(member)
        }
        return members
    }

    private func HasDisjointRecordReferences(node JsonElement) bool {
        let arms = Field(node, "oneOf")
        if arms.ValueKind != JsonValueKind.Array || Text(node, "type") != "object" || !OpenScope(node, "oneOf") ||
           Field(node, "properties").ValueKind != JsonValueKind.Undefined { return false }
        let tags = HashSet[string](StringComparer.Ordinal)
        for arm in arms.EnumerateArray() {
            if !PlainReference(arm) { return false }
            let record = index.Resolve(arm, "$$ref") ?? default(JsonElement)
            let members = OpenMembers(record)
            let tag = Text(Field(Field(record, "properties"), "type"), "const")
            if members == nil || tag == "" || !tags.Add(tag) ||
               !(RequiresType(record) || members.Any(member -> RequiresType(member))) { return false }
        }
        return tags.Count > 0
    }

    private func RequiresType(node JsonElement) bool {
        let required = Field(node, "required")
        return required.ValueKind == JsonValueKind.Array &&
            required.EnumerateArray().Any(name -> name.ValueKind == JsonValueKind.String && name.GetString() == "type")
    }

    private func ProtectedKeys(target JsonElement) HashSet[string] {
        if protectedKeys.TryGetValue(target, out let existing) { return existing }
        let created = HashSet[string](StringComparer.Ordinal)
        protectedKeys.Add(target, created)
        return created
    }

    private func ProtectKeys(target JsonElement, peer JsonElement) {
        let keys = ProtectedKeys(target)
        let properties = Field(peer, "properties")
        if properties.ValueKind == JsonValueKind.Object {
            for property in properties.EnumerateObject() { let _ = keys.Add(property.Name) }
        }
        AddRequiredKeys(keys, peer)
    }

    private func AddRequiredKeys(keys HashSet[string], node JsonElement) {
        let required = Field(node, "required")
        if required.ValueKind == JsonValueKind.Array {
            for name in required.EnumerateArray() {
                if name.ValueKind == JsonValueKind.String { let _ = keys.Add(name.GetString()!!) }
            }
        }
    }

    private func PlainReference(node JsonElement) bool ->
        node.ValueKind == JsonValueKind.Object && node.GetPropertyCount() == 1 && Text(node, "$$ref") != ""

    private func Unconstrained(node JsonElement) bool ->
        (node.ValueKind is JsonValueKind.True or JsonValueKind.Undefined) ||
        (node.ValueKind == JsonValueKind.Object && node.EnumerateObject().All(entry -> SchemaDiffEngine.IsAnnotation(entry.Name)))

    private func WalkChildren(value JsonElement, experimental bool, referenced bool, direction CompatDirection, constraints AdditionConstraints) {
        if index.IsSchemaSite(value) {
            Walk(value, experimental, referenced, true, direction, AdditivePath.Ordinary, constraints)
        } else if value.ValueKind == JsonValueKind.Object {
            for entry in value.EnumerateObject() {
                WalkChildren(entry.Value, experimental, referenced, direction, constraints)
            }
        } else if value.ValueKind == JsonValueKind.Array {
            for item in value.EnumerateArray() {
                WalkChildren(item, experimental, referenced, direction, constraints)
            }
        }
    }
}
