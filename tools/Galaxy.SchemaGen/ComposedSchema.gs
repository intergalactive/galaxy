package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Linq
import System.Text
import System.Text.Json

internal class ComposedSchema {
    internal var DirectRef string = ""
    internal var IsPureLocalDefRef bool = false
    internal var BoolValue bool? = nil
    internal var HasExplicitType bool = false
    internal let Types HashSet[string] = HashSet[string](StringComparer.Ordinal)
    internal var IsNullable bool = false
    internal var ClosedEnum HashSet[string]? = nil
    internal var ExtensibleEnum HashSet[string]? = nil
    internal let Patterns List[string] = List[string]()
    internal var XType string = ""
    internal var XMoney bool = false
    internal var Deprecated bool = false
    internal var DeprecatedSince string = ""
    internal var XReplacedBy string = ""
    internal var ExplicitStability string = ""
    internal var ExplicitXStability string = ""

    // Scalar & collection bounds.
    internal var Minimum float64? = nil
    internal var ExclusiveMinimum float64? = nil
    internal var Maximum float64? = nil
    internal var ExclusiveMaximum float64? = nil
    internal var MultipleOf float64? = nil
    internal var MinLength int32? = nil
    internal var MaxLength int32? = nil
    internal var MinItems int32? = nil
    internal var MaxItems int32? = nil
    internal var MinProperties int32? = nil
    internal var MaxProperties int32? = nil
    internal var UniqueItems bool = false

    // Object shape.
    internal let Fields Dictionary[string, List[JsonElement]] = Dictionary[string, List[JsonElement]](StringComparer.Ordinal)
    internal let FieldSources Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let Required HashSet[string] = HashSet[string](StringComparer.Ordinal)
    internal let RequiredSources Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let DirectRefs HashSet[string] = HashSet[string](StringComparer.Ordinal)
    internal var AdditionalKind string = "open"
    internal let AdditionalSchemas List[JsonElement] = List[JsonElement]()
    internal var HasObjectKeyword bool = false

    // Array / tuple shape.
    internal var TupleItems List[JsonElement]? = nil
    internal var HomogeneousItems List[JsonElement] = List[JsonElement]()
    internal var HasUnconstrainedItems bool = false
    internal var AdditionalItemsKind string = "open"
    internal var AdditionalItemsSchema JsonElement? = nil
    internal var HasArrayKeyword bool = false

    // Unions (excluding 2-branch nullable wrappers unwrapped into IsNullable).
    internal let Unions List[Tuple[string, List[JsonElement]]] = List[Tuple[string, List[JsonElement]]]()

    private let seenRefs HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let patternSet HashSet[string] = HashSet[string](StringComparer.Ordinal)

    internal prop IsObjectLike bool ->
        HasObjectKeyword || Types.Contains("object")

    internal prop IsArrayLike bool ->
        HasArrayKeyword || Types.Contains("array")

    internal prop PrimaryPattern string ->
        if Patterns.Count > 0 { Patterns[0] } else { "" }

    internal init(root JsonElement, node JsonElement) {
        if node.ValueKind == JsonValueKind.Object {
            DirectRef = Text(node, "$$ref")
            IsPureLocalDefRef = CheckPureLocalDefRef(node, DirectRef)
        }
        Merge(root, node, "")
        FinalizeTypes()
    }

    internal init(root JsonElement, fragments List[JsonElement]) {
        if fragments.Count == 1 && fragments[0].ValueKind == JsonValueKind.Object {
            DirectRef = Text(fragments[0], "$$ref")
            IsPureLocalDefRef = CheckPureLocalDefRef(fragments[0], DirectRef)
        }
        for frag in fragments {
            Merge(root, frag, "")
        }
        FinalizeTypes()
    }

    private func Merge(root JsonElement, node JsonElement, currentRef string) {
        if node.ValueKind == JsonValueKind.True {
            if BoolValue == nil {
                BoolValue = true
            }
            return
        }
        if node.ValueKind == JsonValueKind.False {
            BoolValue = false
            return
        }
        if node.ValueKind != JsonValueKind.Object {
            return
        }

        // Capture outer stability/deprecation/replacement markers first so outer annotations override inner $ref.
        let s = Text(node, "stability")
        if ExplicitStability == "" && (s == "stable" || s == "experimental") {
            ExplicitStability = s
        }
        let xs = Text(node, "x-stability")
        if ExplicitXStability == "" && (xs == "stable" || xs == "experimental") {
            ExplicitXStability = xs
        }
        if ExplicitStability == "" && (xs == "stable" || xs == "experimental") {
            ExplicitStability = xs
        }
        if node.TryGetProperty("deprecated", out let depVal) && depVal.ValueKind == JsonValueKind.True {
            Deprecated = true
        }
        if DeprecatedSince == "" {
            let ds = Text(node, "x-deprecated-since")
            if ds != "" {
                DeprecatedSince = ds
            } else {
                let dsAlt = Text(node, "deprecatedSince")
                if dsAlt != "" {
                    DeprecatedSince = dsAlt
                }
            }
        }
        if XReplacedBy == "" {
            let rb = Text(node, "x-replaced-by")
            if rb != "" {
                XReplacedBy = rb
            }
        }
        let xt = Text(node, "x-type")
        if XType == "" && xt != "" {
            XType = xt
        }
        if node.TryGetProperty("x-money", out let moneyVal) && moneyVal.ValueKind == JsonValueKind.True {
            XMoney = true
        }

        // Follow $ref while STILL merging sibling keywords on this node (draft 2019-09 semantics).
        let pointer = Text(node, "$$ref")
        if pointer != "" {
            if currentRef == "" && IsLocalDefinitionPointer(pointer) {
                let _ = DirectRefs.Add(pointer)
            }
            if seenRefs.Add(pointer) {
                if let target = ApiShape.Resolve(root, pointer) {
                    let refTag = if currentRef != "" { currentRef } else if IsLocalDefinitionPointer(pointer) { pointer } else { "" }
                    Merge(root, target, refTag)
                }
            }
        }

        // Merge allOf branches.
        let allOf = Field(node, "allOf")
        if allOf.ValueKind == JsonValueKind.Array {
            for branch in allOf.EnumerateArray() {
                Merge(root, branch, currentRef)
            }
        }

        // Handle type keyword.
        if node.TryGetProperty("type", out let typeProp) {
            let fragmentTypes = HashSet[string](StringComparer.Ordinal)
            if typeProp.ValueKind == JsonValueKind.String {
                let _ = fragmentTypes.Add(typeProp.GetString()!!)
            } else if typeProp.ValueKind == JsonValueKind.Array {
                var hasNull = false
                var hasNonNull = false
                for item in typeProp.EnumerateArray() {
                    if item.ValueKind == JsonValueKind.String {
                        let t = item.GetString()!!
                        if t == "null" {
                            hasNull = true
                        } else {
                            hasNonNull = true
                            let _ = fragmentTypes.Add(t)
                        }
                    }
                }
                if hasNull && hasNonNull {
                    IsNullable = true
                } else if hasNull {
                    let _ = fragmentTypes.Add("null")
                }
            }
            if fragmentTypes.Count > 0 {
                if !HasExplicitType {
                    Types.UnionWith(fragmentTypes)
                    HasExplicitType = true
                } else {
                    Types.IntersectWith(fragmentTypes)
                }
            }
        }

        // Handle const and closed enum.
        if node.TryGetProperty("const", out let constVal) {
            let single = HashSet[string](StringComparer.Ordinal){CanonicalJson.Token(constVal)}
            MergeClosedEnum(single)
            if !HasExplicitType {
                let _ = Types.Add(JsonTypeOf(constVal))
                HasExplicitType = true
            }
        }
        if node.TryGetProperty("enum", out let enumVal) && enumVal.ValueKind == JsonValueKind.Array {
            let set = HashSet[string](StringComparer.Ordinal)
            let enumTypes = HashSet[string](StringComparer.Ordinal)
            for item in enumVal.EnumerateArray() {
                let _ = set.Add(CanonicalJson.Token(item))
                let _ = enumTypes.Add(JsonTypeOf(item))
            }
            MergeClosedEnum(set)
            if !HasExplicitType && enumTypes.Count > 0 {
                if enumTypes.Contains("null") && enumTypes.Count > 1 {
                    IsNullable = true
                    let _ = enumTypes.Remove("null")
                }
                Types.UnionWith(enumTypes)
                HasExplicitType = true
            }
        }

        // Handle x-extensible-enum.
        let ext = Field(node, "x-extensible-enum")
        if ext.ValueKind == JsonValueKind.Array {
            let set = HashSet[string](StringComparer.Ordinal)
            for item in ext.EnumerateArray() {
                if item.ValueKind == JsonValueKind.String {
                    let _ = set.Add(item.GetString()!!)
                }
            }
            if let existingExt = ExtensibleEnum {
                existingExt.UnionWith(set)
            } else {
                ExtensibleEnum = set
            }
            if !HasExplicitType {
                let _ = Types.Add("string")
                HasExplicitType = true
            }
        }

        // Handle pattern.
        let pat = Text(node, "pattern")
        if pat != "" && patternSet.Add(pat) {
            Patterns.Add(pat)
        }

        // Handle scalar bounds (tightest effective bound across allOf).
        if TryGetDouble(node, "minimum", out let minV) {
            Minimum = if let cur = Minimum { Math.Max(cur, minV) } else { minV }
        }
        if TryGetDouble(node, "exclusiveMinimum", out let exMinV) {
            ExclusiveMinimum = if let cur = ExclusiveMinimum { Math.Max(cur, exMinV) } else { exMinV }
        }
        if TryGetDouble(node, "maximum", out let maxV) {
            Maximum = if let cur = Maximum { Math.Min(cur, maxV) } else { maxV }
        }
        if TryGetDouble(node, "exclusiveMaximum", out let exMaxV) {
            ExclusiveMaximum = if let cur = ExclusiveMaximum { Math.Min(cur, exMaxV) } else { exMaxV }
        }
        if TryGetDouble(node, "multipleOf", out let multV) {
            MultipleOf = multV
        }
        if TryGetInt32(node, "minLength", out let minLen) {
            MinLength = if let cur = MinLength { Math.Max(cur, minLen) } else { minLen }
        }
        if TryGetInt32(node, "maxLength", out let maxLen) {
            MaxLength = if let cur = MaxLength { Math.Min(cur, maxLen) } else { maxLen }
        }
        if TryGetInt32(node, "minItems", out let minIt) {
            MinItems = if let cur = MinItems { Math.Max(cur, minIt) } else { minIt }
        }
        if TryGetInt32(node, "maxItems", out let maxIt) {
            MaxItems = if let cur = MaxItems { Math.Min(cur, maxIt) } else { maxIt }
        }
        if TryGetInt32(node, "minProperties", out let minP) {
            MinProperties = if let cur = MinProperties { Math.Max(cur, minP) } else { minP }
        }
        if TryGetInt32(node, "maxProperties", out let maxP) {
            MaxProperties = if let cur = MaxProperties { Math.Min(cur, maxP) } else { maxP }
        }
        if node.TryGetProperty("uniqueItems", out let uniq) && uniq.ValueKind == JsonValueKind.True {
            UniqueItems = true
        }

        // Handle object keywords.
        let props = Field(node, "properties")
        if props.ValueKind == JsonValueKind.Object {
            HasObjectKeyword = true
            for entry in props.EnumerateObject() {
                if Fields.TryGetValue(entry.Name, out let existing) {
                    if FieldSources[entry.Name] != currentRef {
                        FieldSources[entry.Name] = ""
                    }
                    existing.Add(entry.Value)
                } else {
                    let created = List[JsonElement]{entry.Value}
                    Fields[entry.Name] = created
                    FieldSources[entry.Name] = currentRef
                }
            }
        }
        let req = Field(node, "required")
        if req.ValueKind == JsonValueKind.Array {
            HasObjectKeyword = true
            for item in req.EnumerateArray() {
                if item.ValueKind == JsonValueKind.String {
                    let name = item.GetString()!!
                    let _ = Required.Add(name)
                    if !RequiredSources.ContainsKey(name) {
                        RequiredSources[name] = currentRef
                    } else if currentRef == "" {
                        RequiredSources[name] = ""
                    }
                }
            }
        }
        if node.TryGetProperty("additionalProperties", out let addProps) {
            HasObjectKeyword = true
            if addProps.ValueKind == JsonValueKind.False {
                AdditionalKind = "closed"
                AdditionalSchemas.Clear()
            } else if addProps.ValueKind == JsonValueKind.Object && addProps.GetPropertyCount() > 0 {
                if AdditionalKind != "closed" {
                    AdditionalKind = "typed"
                    AdditionalSchemas.Add(addProps)
                }
            }
        }

        // Handle array / tuple keywords.
        if node.TryGetProperty("prefixItems", out let prefixItems) && prefixItems.ValueKind == JsonValueKind.Array {
            HasArrayKeyword = true
            let list = List[JsonElement]()
            for item in prefixItems.EnumerateArray() {
                list.Add(item)
            }
            TupleItems = list
        }
        if node.TryGetProperty("items", out let items) {
            HasArrayKeyword = true
            if items.ValueKind == JsonValueKind.Array {
                let list = List[JsonElement]()
                for item in items.EnumerateArray() {
                    list.Add(item)
                }
                TupleItems = list
            } else if items.ValueKind == JsonValueKind.Object {
                if items.GetPropertyCount() == 0 {
                    HasUnconstrainedItems = true
                } else {
                    HomogeneousItems.Add(items)
                }
            } else if items.ValueKind == JsonValueKind.True {
                HasUnconstrainedItems = true
            } else if items.ValueKind == JsonValueKind.False {
                HomogeneousItems.Add(items)
            }
        }
        if node.TryGetProperty("additionalItems", out let addItems) {
            HasArrayKeyword = true
            if addItems.ValueKind == JsonValueKind.False {
                AdditionalItemsKind = "closed"
                AdditionalItemsSchema = nil
            } else if addItems.ValueKind == JsonValueKind.Object && addItems.GetPropertyCount() > 0 {
                if AdditionalItemsKind != "closed" {
                    AdditionalItemsKind = "typed"
                    AdditionalItemsSchema = addItems
                }
            }
        }

        // Handle oneOf / anyOf (unwrapping 2-branch nullable sugar cleanly).
        for keyword in []string{"oneOf", "anyOf"} {
            let arr = Field(node, keyword)
            if arr.ValueKind != JsonValueKind.Array || arr.GetArrayLength() == 0 {
                continue
            }
            if arr.GetArrayLength() == 2 {
                let b0 = arr[0]
                let b1 = arr[1]
                let b0Null = IsNullOnlyBranch(root, b0)
                let b1Null = IsNullOnlyBranch(root, b1)
                if b0Null && !b1Null {
                    IsNullable = true
                    Merge(root, b1, currentRef)
                    continue
                }
                if b1Null && !b0Null {
                    IsNullable = true
                    Merge(root, b0, currentRef)
                    continue
                }
            }
            let branches = List[JsonElement]()
            for item in arr.EnumerateArray() {
                branches.Add(item)
            }
            Unions.Add(Tuple.Create(keyword, branches))
        }
    }

    private func FinalizeTypes() {
        if HasExplicitType {
            return
        }
        if Patterns.Count > 0 || MinLength != nil || MaxLength != nil {
            let _ = Types.Add("string")
        } else if HasObjectKeyword && !HasArrayKeyword && Unions.Count == 0 {
            let _ = Types.Add("object")
        } else if HasArrayKeyword && !HasObjectKeyword && Unions.Count == 0 {
            let _ = Types.Add("array")
        }
    }

    private func MergeClosedEnum(next HashSet[string]) {
        if let existing = ClosedEnum {
            existing.IntersectWith(next)
        } else {
            ClosedEnum = next
        }
    }

    private func IsNullOnlyBranch(root JsonElement, branch JsonElement) bool {
        var cur = branch
        let seen = HashSet[string](StringComparer.Ordinal)
        while cur.ValueKind == JsonValueKind.Object && Text(cur, "$$ref") != "" {
            let p = Text(cur, "$$ref")
            if !seen.Add(p) { break }
            if let target = ApiShape.Resolve(root, p) { cur = target } else { break }
        }
        return cur.ValueKind == JsonValueKind.Object && Text(cur, "type") == "null" &&
               !cur.TryGetProperty("properties", out _) && !cur.TryGetProperty("items", out _)
    }

    private func CheckPureLocalDefRef(node JsonElement, pointer string) bool {
        if !IsLocalDefinitionPointer(pointer) {
            return false
        }
        for entry in node.EnumerateObject() {
            let k = entry.Name
            if k != "$$ref" && k != "description" && k != "title" && k != "$$comment" &&
               k != "x-feature" && k != "x-secret" && k != "x-stability" &&
               k != "deprecated" && k != "x-deprecated-since" && k != "deprecatedSince" && k != "x-replaced-by" {
                return false
            }
        }
        return true
    }

    private func TryGetDouble(node JsonElement, key string, out value float64) bool {
        value = 0.0
        if node.TryGetProperty(key, out let el) && el.ValueKind == JsonValueKind.Number {
            return el.TryGetDouble(out value)
        }
        return false
    }

    private func TryGetInt32(node JsonElement, key string, out value int32) bool {
        value = 0
        if node.TryGetProperty(key, out let el) && el.ValueKind == JsonValueKind.Number {
            return el.TryGetInt32(out value)
        }
        return false
    }

    private func JsonTypeOf(value JsonElement) string {
        return switch value.ValueKind {
            case JsonValueKind.String: "string"
            case JsonValueKind.True or JsonValueKind.False: "boolean"
            case JsonValueKind.Null: "null"
            case JsonValueKind.Object: "object"
            case JsonValueKind.Array: "array"
            case JsonValueKind.Number: if value.TryGetInt64(out _) { "integer" } else { "number" }
            default: "any"
        }
    }
}

internal shared class CanonicalJson {
    internal func Token(value JsonElement) string {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms)
        WriteCanonical(writer, value)
        writer.Flush()
        return Encoding.UTF8.GetString(ms.ToArray())
    }

    internal func SchemaFingerprint(root JsonElement, node JsonElement) string {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms)
        WriteSchemaCanonical(writer, root, node, HashSet[string](StringComparer.Ordinal))
        writer.Flush()
        return Encoding.UTF8.GetString(ms.ToArray())
    }

    private func WriteCanonical(writer Utf8JsonWriter, value JsonElement) {
        switch value.ValueKind {
            case JsonValueKind.Object {
                writer.WriteStartObject()
                for entry in value.EnumerateObject().OrderBy(p -> p.Name, StringComparer.Ordinal) {
                    writer.WritePropertyName(entry.Name)
                    WriteCanonical(writer, entry.Value)
                }
                writer.WriteEndObject()
            }
            case JsonValueKind.Array {
                writer.WriteStartArray()
                for item in value.EnumerateArray() {
                    WriteCanonical(writer, item)
                }
                writer.WriteEndArray()
            }
            default {
                value.WriteTo(writer)
            }
        }
    }

    private func WriteSchemaCanonical(writer Utf8JsonWriter, root JsonElement, value JsonElement, activeRefs HashSet[string]) {
        if value.ValueKind != JsonValueKind.Object {
            WriteCanonical(writer, value)
            return
        }
        let pointer = Text(value, "$$ref")
        if pointer != "" && value.GetPropertyCount() == 1 {
            if activeRefs.Add(pointer) {
                if let target = ApiShape.Resolve(root, pointer) {
                    WriteSchemaCanonical(writer, root, target, activeRefs)
                    let _ = activeRefs.Remove(pointer)
                    return
                }
                let _ = activeRefs.Remove(pointer)
            } else {
                writer.WriteStringValue("cycle:$pointer")
                return
            }
        }
        writer.WriteStartObject()
        for entry in value.EnumerateObject().OrderBy(p -> p.Name, StringComparer.Ordinal) {
            if entry.Name == "description" || entry.Name == "title" || entry.Name == "$$comment" || entry.Name == "examples" {
                continue
            }
            writer.WritePropertyName(entry.Name)
            if entry.Name == "required" && entry.Value.ValueKind == JsonValueKind.Array {
                writer.WriteStartArray()
                for s in entry.Value.EnumerateArray().Select(e -> e.GetString() ?? "").OrderBy(x -> x, StringComparer.Ordinal) {
                    writer.WriteStringValue(s)
                }
                writer.WriteEndArray()
            } else {
                WriteSchemaCanonical(writer, root, entry.Value, activeRefs)
            }
        }
        writer.WriteEndObject()
    }
}
