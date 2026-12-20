package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Linq
import System.Text.Json

internal class CompatUseSites {
    private let index CompatSchemaIndex
    private let stable HashSet[JsonElement] = HashSet[JsonElement]()
    private let opaque HashSet[JsonElement] = HashSet[JsonElement]()
    private let directions HashSet[(JsonElement, CompatDirection)] = HashSet[(JsonElement, CompatDirection)]()
    private let seen HashSet[(JsonElement, bool, bool, bool, CompatDirection)] =
        HashSet[(JsonElement, bool, bool, bool, CompatDirection)]()
    private let eventUnions HashSet[JsonElement] = HashSet[JsonElement]()

    shared {
        private let referenceKeywords []string = []string{"$$ref", "$$recursiveRef"}
    }

    internal init(index CompatSchemaIndex) {
        this.index = index
    }

    internal func Stable(node JsonElement) bool -> stable.Contains(node)
    internal func Opaque(node JsonElement) bool -> opaque.Contains(node)
    internal func HasDirection(node JsonElement, direction CompatDirection) bool -> directions.Contains((node, direction))
    internal func Persisted(node JsonElement) bool -> HasDirection(node, CompatDirection.Persisted)
    internal func HasPersistedUse(node JsonElement) bool ->
        Persisted(node) ||
        (node.ValueKind == JsonValueKind.Object && node.EnumerateObject().Any(p -> HasPersistedUse(p.Value))) ||
        (node.ValueKind == JsonValueKind.Array && node.EnumerateArray().Any(p -> HasPersistedUse(p)))
    internal func IsReferenced(node JsonElement) bool ->
        index.IsReferenceTarget(node) || HasDirection(node, CompatDirection.Invariant)
    internal func HasReferenceInto(node JsonElement, positionalOnly bool = false) bool ->
        index.HasReferenceInto(node, positionalOnly)
    internal func HasStableUse(node JsonElement) bool -> HasStableUse(node, HashSet[JsonElement]())

    internal func RegisterEventUnion(node JsonElement) {
        if DocumentProof.TaggedBranches(node) != nil {
            let _ = eventUnions.Add(node)
        }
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
                        AddRoot(declaration.Value, false, CompatDirection.Invariant)
                    }
                }
                AddDeclarationUses(entry.Value)
            }
        }
    }

    internal func AddRoot(node JsonElement, experimental bool, direction CompatDirection, excluded HashSet[string]? = nil) {
        Walk(node, experimental, false, false, direction, excluded)
    }

    private func Walk(node JsonElement, experimental bool, referenced bool, underOpaque bool, direction CompatDirection,
                      excluded HashSet[string]? = nil) {
        if (node.ValueKind != JsonValueKind.Object && !SchemaRules.IsBoolean(node)) ||
           !seen.Add((node, experimental, referenced, underOpaque, direction)) {
            return
        }
        let declared = Text(node, "x-stability")
        let isExperimental = if referenced || underOpaque {
            // A target or opaque arm cannot relax an incoming stable use.
            experimental && declared != "stable"
        } else {
            SchemaDiffEngine.Experimental(node, experimental)
        }
        let persisted = direction == CompatDirection.Persisted
        if !persisted && (declared == "stable" || ((referenced || underOpaque) && !isExperimental)) {
            let _ = stable.Add(node)
        }
        if referenced {
            if underOpaque {
                let _ = opaque.Add(node)
            }
            let _ = directions.Add((node, direction))
        }
        if node.ValueKind != JsonValueKind.Object {
            return
        }
        let opaqueShape = underOpaque || SchemaDiffEngine.OpaqueShape(node)
        for keyword in referenceKeywords {
            if let target = index.Resolve(node, keyword) {
                Walk(target, isExperimental, true, opaqueShape || SchemaDiffEngine.HasReferenceSiblings(node), direction)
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
                for branch in field.Value.EnumerateArray() {
                    if !persisted || !DocumentProof.DirectlyPinned(branch) {
                        Walk(branch, DocumentProof.ExperimentalEvent(branch), referenced, underOpaque, direction)
                    }
                }
            } else if field.Name == "properties" && field.Value.ValueKind == JsonValueKind.Object {
                for property in field.Value.EnumerateObject() {
                    Walk(property.Value, isExperimental, referenced, opaqueShape, direction)
                }
            } else {
                WalkChildren(field.Value, isExperimental, referenced, direction)
            }
        }
    }

    private func WalkChildren(value JsonElement, experimental bool, referenced bool, direction CompatDirection) {
        if index.IsSchemaSite(value) {
            Walk(value, experimental, referenced, true, direction)
        } else if value.ValueKind == JsonValueKind.Object {
            for entry in value.EnumerateObject() {
                WalkChildren(entry.Value, experimental, referenced, direction)
            }
        } else if value.ValueKind == JsonValueKind.Array {
            for item in value.EnumerateArray() {
                WalkChildren(item, experimental, referenced, direction)
            }
        }
    }
}
