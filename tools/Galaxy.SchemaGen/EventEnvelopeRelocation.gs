package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Linq
import System.Text.Json
import System.Text.Json.Nodes

internal shared class EventEnvelopeRelocation {
    // Distribute the old common conjunction across the same dispatch arms.
    // A standalone reference to a branch would also see the new constraints.
    internal func ProvesEquivalent(before JsonElement, after JsonElement, oldIndex CompatSchemaIndex, newIndex CompatSchemaIndex) bool {
        let (oldUnion, location, duplicate) = SpecialEventDefinition(before, "SessionEvent")
        let (newUnion, newLocation, newDuplicate) = SpecialEventDefinition(after, "SessionEvent")
        let (envelope, envelopePath, envelopeDuplicate) = SpecialEventDefinition(after, "SessionEventEnvelope")
        let common = Field(oldUnion, "properties")
        let shared = Field(envelope, "properties")
        let choices = Field(oldUnion, "oneOf")
        if duplicate || newDuplicate || envelopeDuplicate || location != newLocation ||
           Text(oldUnion, "type") != "object" || Text(envelope, "type") != "object" ||
           common.ValueKind != JsonValueKind.Object || shared.ValueKind != JsonValueKind.Object ||
           Field(newUnion, "properties").ValueKind != JsonValueKind.Undefined ||
           Field(newUnion, "required").ValueKind != JsonValueKind.Undefined ||
           choices.ValueKind != JsonValueKind.Array || !JsonElement.DeepEquals(choices, Field(newUnion, "oneOf")) ||
           !SimpleScope(oldUnion, "oneOf") || !SimpleScope(envelope, "") {
            return false
        }
        for member in common.EnumerateObject() {
            if !SameSchema(member.Value, Field(shared, member.Name), assertionsOnly: true) { return false }
        }

        let oldArms = HashSet[JsonElement](choices.EnumerateArray())
        let newArms = HashSet[JsonElement](Field(newUnion, "oneOf").EnumerateArray())
        if oldArms.Any(arm -> oldIndex.IsReferenceTarget(arm)) || newArms.Any(arm -> newIndex.IsReferenceTarget(arm)) { return false }
        let clone = JsonNode.Parse(after.GetRawText())!!
        let container = location.Split('/')[1]
        let rewritten = clone[container]!!["SessionEvent"]!!
        rewritten["properties"] = JsonNode.Parse(common.GetRawText())
        let commonRequired = Field(oldUnion, "required")
        if commonRequired.ValueKind == JsonValueKind.Array { rewritten["required"] = JsonNode.Parse(commonRequired.GetRawText()) }
        for arm in oldArms {
            let pointer = Text(arm, "$$ref")
            let tokens = pointer.Split('/')
            if tokens.Length != 3 || tokens[0] != "#" || !(tokens[1] is "definitions" or "$$defs") || arm.GetPropertyCount() != 1 {
                return false
            }
            let name = tokens[2]
            let oldBranch = Field(Field(before, tokens[1]), name)
            let newBranch = Field(Field(after, tokens[1]), name)
            if !SimpleScope(oldBranch, "") || !SimpleScope(newBranch, "allOf") ||
               Text(oldBranch, "type") != "object" || Text(newBranch, "type") != "object" ||
               oldIndex.HasReferenceIntoExcept(oldBranch, oldArms) || newIndex.HasReferenceIntoExcept(newBranch, newArms) {
                return false
            }
            let composition = Field(newBranch, "allOf")
            if composition.ValueKind != JsonValueKind.Array || composition.GetArrayLength() != 1 ||
               composition[0].ValueKind != JsonValueKind.Object || composition[0].GetPropertyCount() != 1 ||
               Text(composition[0], "$$ref") != "#$envelopePath" {
                return false
            }
            let oldFields = Field(oldBranch, "properties")
            for member in shared.EnumerateObject() {
                if Field(common, member.Name).ValueKind == JsonValueKind.Undefined &&
                   !ImpliedByBranch(member.Name, member.Value, Field(oldFields, member.Name)) {
                    return false
                }
            }
            let oldRequired = Required(oldUnion)
            let oldOwnRequired = Required(oldBranch)
            let newRequired = Required(envelope)
            let newOwnRequired = Required(newBranch)
            if oldRequired == nil || oldOwnRequired == nil || newRequired == nil || newOwnRequired == nil { return false }
            oldRequired.UnionWith(oldOwnRequired)
            newRequired.UnionWith(newOwnRequired)
            if !oldRequired.SetEquals(newRequired) { return false }
            let record = clone[tokens[1]]!![name]!!.AsObject()
            let _ = record.Remove("allOf")
            let required = Field(oldBranch, "required")
            if required.ValueKind == JsonValueKind.Array { record["required"] = JsonNode.Parse(required.GetRawText()) }
            else { let _ = record.Remove("required") }
        }
        using let normalized = JsonDocument.Parse(clone.ToJsonString())
        return SameSchema(before, normalized.RootElement)
    }

    private func SimpleScope(node JsonElement, extra string) bool ->
        node.ValueKind == JsonValueKind.Object && node.EnumerateObject().All(entry ->
            (entry.Name is "type" or "properties" or "required" or "stability" or "visibility") ||
            entry.Name == extra || SchemaDiffEngine.IsAnnotation(entry.Name))

    private func Required(node JsonElement) HashSet[string]? {
        let names = Field(node, "required")
        let set = HashSet[string](StringComparer.Ordinal)
        if names.ValueKind == JsonValueKind.Undefined { return set }
        if names.ValueKind != JsonValueKind.Array { return nil }
        for name in names.EnumerateArray() {
            if name.ValueKind != JsonValueKind.String || !set.Add(name.GetString()!!) { return nil }
        }
        return set
    }

    private func ImpliedByBranch(wire string, shared JsonElement, own JsonElement) bool {
        if SameSchema(shared, own, assertionsOnly: true) { return true }
        if shared.ValueKind != JsonValueKind.Object { return false }
        let assertions = shared.EnumerateObject().Where(entry -> !SchemaDiffEngine.IsAnnotation(entry.Name)).ToArray()
        if assertions.Length == 0 { return true }
        // A nonempty string literal already satisfies the envelope type marker.
        let literal = Text(own, "const")
        let min = Field(shared, "minLength")
        return wire == "type" && literal.Length > 0 && Text(shared, "type") == "string" &&
               assertions.All(entry -> entry.Name is "type" or "minLength") &&
               (min.ValueKind == JsonValueKind.Undefined ||
                min.ValueKind == JsonValueKind.Number && min.TryGetInt32(out let length) && length <= 1)
    }

    private func SameSchema(before JsonElement, after JsonElement, assertionsOnly bool = false) bool {
        if before.ValueKind != after.ValueKind { return false }
        if before.ValueKind != JsonValueKind.Object { return JsonElement.DeepEquals(before, after) }
        for name in before.EnumerateObject().Concat(after.EnumerateObject()).Select(entry -> entry.Name).Distinct(StringComparer.Ordinal) {
            if name == "x-raw-json" || (assertionsOnly && SchemaDiffEngine.IsAnnotation(name)) { continue }
            let left = Field(before, name)
            let right = Field(after, name)
            if left.ValueKind != right.ValueKind { return false }
            if (name is "definitions" or "$$defs" or "properties" or "events" or "patternProperties" or "dependentSchemas") &&
               left.ValueKind == JsonValueKind.Object {
                if left.GetPropertyCount() != right.GetPropertyCount() ||
                   !left.EnumerateObject().All(entry -> SameSchema(entry.Value, Field(right, entry.Name), assertionsOnly)) { return false }
            } else if (name is "additionalProperties" or "items" or "contains" or "propertyNames" or "not" or "if" or "then" or "else") &&
                      left.ValueKind == JsonValueKind.Object {
                if !SameSchema(left, right, assertionsOnly) { return false }
            } else if !JsonElement.DeepEquals(left, right) { return false }
        }
        return true
    }
}
