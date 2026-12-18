package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json

internal partial class WireEmitter {
    private func KindUnion(root JsonElement, name string, site JsonElement, anchor JsonElement?) bool {
        if let choice = FindKindUnion(site, anchor) {
            if choice.ThroughAllOf {
                // Keep future arms intact when the enclosing intersection cannot be projected as a flat union.
                Scalar(name, site, "JsonElement")
            } else {
                Union(root, name, choice.Cases, nil, site, anchor, choice.Schema, choice.Anchor)
            }
            return true
        }
        return false
    }

    private func FindKindUnion(site JsonElement, inheritedAnchor JsonElement?) KindUnionSite? {
        var found KindUnionSite? = nil
        var choiceSeen = false
        let visited = HashSet[(JsonElement, JsonElement?)]()
        let pending = Stack[(JsonElement, JsonElement?, bool)]()
        pending.Push((site, inheritedAnchor, false))
        while pending.TryPop(out let node) {
            let (schema, inherited, throughAllOf) = node
            let anchor = references.UpdateDynamicAnchor(schema, inherited)
            if schema.ValueKind != JsonValueKind.Object || !visited.Add((schema, anchor)) {
                continue
            }
            if Field(schema, "oneOf").ValueKind == JsonValueKind.Array {
                if choiceSeen {
                    return nil
                }
                choiceSeen = true
                if let cases = KindCases(schema, anchor, site, inheritedAnchor) {
                    found = KindUnionSite(schema, anchor, cases, throughAllOf)
                }
            }
            let parts = Field(schema, "allOf")
            if parts.ValueKind == JsonValueKind.Array {
                var index = parts.GetArrayLength()
                while index > 0 {
                    index = index - 1
                    pending.Push((parts[index], anchor, true))
                }
            }
            // Process the direct reference chain before allOf arms.
            let keyword = ReferenceKeyword(schema)
            if keyword != "" {
                pending.Push((Target(references, schema, keyword, anchor), anchor, throughAllOf))
            }
        }
        return found
    }

    private func KindCases(
        schema JsonElement, anchor JsonElement?, enclosing JsonElement, enclosingAnchor JsonElement?
    ) SortedDictionary[string, JsonElement]? {
        let alternatives = Field(schema, "oneOf")
        // Required only applies to objects. Nullable wrappers are handled by ValueBranch.
        if !ExplicitObject(references, enclosing, enclosingAnchor, HashSet[(JsonElement, JsonElement?)](), nil) ||
           HasDiscriminatorMapConstraint(references, enclosing, enclosingAnchor, "kind", requireReferences: false) {
            return nil
        }
        let common = ObjectShape(references, enclosing, enclosingAnchor, unconditionalOnly: true)
        let cases = SortedDictionary[string, JsonElement](StringComparer.Ordinal)
        for arm in alternatives.EnumerateArray() {
            if AnalyzeNull(references, arm, anchor, HashSet[(JsonElement, JsonElement?)]()) == NullRule.Only {
                return nil
            }
            let branch = ObjectShape(references, arm, anchor, unconditionalOnly: true)
            if !common.Required.Contains("kind") && !branch.Required.Contains("kind") {
                return nil
            }
            let result = ResolveDiscriminator(references, common, branch, "kind")
            if let kind = result.Value {
                if kind != "" && cases.TryAdd(kind, arm) {
                    continue
                }
            }
            return nil
        }
        return if cases.Count > 0 { cases } else { nil }
    }

    internal func Events(root JsonElement) {
        Definitions(root)
        let envelope = SpecialEventDefinition(root, "SessionEventEnvelope")
        let union = SpecialEventDefinition(root, "SessionEvent")
        Register("SessionEventEnvelope")
        let shape = ObjectShape(references, envelope)
        // Earlier schema versions declared only type/data. Supply the common
        // envelope members for these documents without making them mandatory.
        using let defaults = JsonDocument.Parse(
            "{\"id\":{\"type\":\"string\"},\"timestamp\":{\"type\":\"string\"}," +
            "\"parentId\":{\"type\":[\"string\",\"null\"]},\"type\":{\"type\":\"string\"},\"data\":{}," +
            "\"ephemeral\":{\"type\":\"boolean\"},\"agentId\":{\"type\":\"string\"}}")
        for field in defaults.RootElement.EnumerateObject() {
            let _ = shape.Fields.TryAdd(field.Name, field.Value)
        }
        for field in []string{"type", "data"} {
            shape.Fields[field] = defaults.RootElement.GetProperty(field)
            let _ = shape.ConflictingFields.Remove(field)
            let _ = shape.Anchors.Remove(field)
            let _ = shape.Required.Add(field)
        }
        let declared = Field(envelope, "properties")
        if Field(envelope, "oneOf").ValueKind == JsonValueKind.Array && declared.ValueKind == JsonValueKind.Object {
            // The common envelope declares the wire order, even when case fields are collected first.
            let fields = Dictionary[string, JsonElement](shape.Fields, StringComparer.Ordinal)
            shape.Fields.Clear()
            for entry in declared.EnumerateObject() {
                shape.Fields.Add(entry.Name, fields[entry.Name])
            }
            for (field, schema) in fields {
                let _ = shape.Fields.TryAdd(field, schema)
            }
        }
        ObjectDto(root, "SessionEventEnvelope", shape)

        let cases = SortedDictionary[string, JsonElement](StringComparer.Ordinal)
        let dataAnchors = Dictionary[string, JsonElement?](StringComparer.Ordinal)
        let rawPayloads = HashSet[string](StringComparer.Ordinal)
        let envelopeCommon = ObjectShape(references, envelope, unconditionalOnly: true)
        let rootCommon = ObjectShape(references, root, unconditionalOnly: true)
        let events = Field(root, "events")
        if events.ValueKind == JsonValueKind.Object {
            for item in events.EnumerateObject() {
                AddCase(cases, item.Name, item.Value)
                if LosesCommonEventData(envelopeCommon, item.Value, nil) || LosesCommonEventData(rootCommon, item.Value, nil) {
                    let _ = rawPayloads.Add(item.Name)
                }
            }
        }
        let unionCommon = ObjectShape(references, union, unconditionalOnly: true)
        for (candidate, common) in [](JsonElement, ObjectShape){(root, rootCommon), (union, unionCommon), (envelope, envelopeCommon)} {
            let alternatives = Field(candidate, "oneOf")
            if alternatives.ValueKind == JsonValueKind.Array {
                let anchor = references.UpdateDynamicAnchor(candidate, nil)
                for i in 0 ... alternatives.GetArrayLength() {
                    let branch = alternatives[i]
                    let path = "${references.PathOf(candidate)}/oneOf/$i"
                    let tagShape = ObjectShape(references, branch, anchor, unconditionalOnly: true)
                    let result = if HasDiscriminatorMapConstraint(references, candidate, nil, "type", skipChoice: true) ||
                                    HasDiscriminatorMapConstraint(references, branch, anchor, "type") {
                        StringLiteralResolution(StringLiteralState.Unsupported, nil)
                    } else { ResolveDiscriminator(references, common, tagShape, "type") }
                    let tag = RequireEventDiscriminator(result, "type", path)
                    let branchShape = ObjectShape(references, branch)
                    if !branchShape.Fields.TryGetValue("data", out let data) {
                        throw InvalidDataException("$path: session event branch requires data.")
                    }
                    AddCase(cases, tag, data)
                    let anchor = branchShape.Anchors.GetValueOrDefault("data")
                    if branchShape.ConflictingFields.Contains("data") || LosesCommonEventData(envelopeCommon, data, anchor) ||
                       LosesCommonEventData(rootCommon, data, anchor) ||
                       (candidate.Equals(union) && LosesCommonEventData(unionCommon, data, anchor)) {
                        let _ = rawPayloads.Add(tag)
                    }
                    dataAnchors.Add(tag, anchor)
                }
            }
        }
        Register("SessionEvent")
        Union(root, "SessionEvent", cases, shape, dataAnchors: dataAnchors, rawPayloads: rawPayloads)
    }

    private func SpecialEventDefinition(root JsonElement, name string) JsonElement {
        let legacy = Field(Field(root, "definitions"), name)
        let current = Field(Field(root, "$$defs"), name)
        if legacy.ValueKind != JsonValueKind.Undefined && current.ValueKind != JsonValueKind.Undefined {
            throw InvalidDataException("Duplicate generated type '$name'.")
        }
        return if legacy.ValueKind != JsonValueKind.Undefined { legacy } else { current }
    }

    private func LosesCommonEventData(common ObjectShape, data JsonElement, anchor JsonElement?) bool {
        if !common.Declarations.TryGetValue("data", out let declarations) {
            return false
        }
        let (branch, branchAnchor, projection) = ValueBranch(references, data, anchor)
        let payload = if projection == nil { ObjectShape(references, branch, branchAnchor) }
                      else { ObjectShape(references, data, anchor, nullableChoice: projection) }
        let tagged = if projection == nil && !MixedAlternatives(references, branch, branchAnchor) {
            FindKindUnion(branch, branchAnchor)
        } else { nil }
        if let discovered = tagged {
            if discovered.ThroughAllOf {
                return false
            }
        }
        let closesExtras = ExcludesExtraObjectKeys(data, anchor, HashSet[(JsonElement, JsonElement?)]())
        for (declared, _, declaredAnchor) in declarations {
            if common.EquivalentField(declared, declaredAnchor, data, anchor) {
                continue
            }
            let shared = ObjectShape(references, declared, declaredAnchor)
            let sharedExtras = shared.RequiresRawAdditional() || shared.Additional.ValueKind == JsonValueKind.True ||
                               shared.Additional.ValueKind == JsonValueKind.Object
            if shared.Fields.Count == 0 && !sharedExtras {
                continue
            }
            if let union = tagged {
                for arm in union.Cases.Values {
                    let shape = SharedUnionPayload(branch, branchAnchor, union.Schema, arm, union.Anchor)
                    let armClosed = closesExtras ||
                        ExcludesExtraObjectKeys(arm, union.Anchor, HashSet[(JsonElement, JsonElement?)]())
                    if let emitted = shape {
                        if LosesSharedEventData(shared, sharedExtras, emitted, armClosed) {
                            return true
                        }
                    } else {
                        let (value, valueAnchor, choice) = ValueBranch(references, arm, union.Anchor)
                        if choice == nil && !MixedAlternatives(references, value, valueAnchor) &&
                           FindKindUnion(value, valueAnchor) != nil {
                            // Do not infer preservation from another tagged union's flattened fields.
                            if shared.Fields.Count > 0 || (sharedExtras && !armClosed) {
                                return true
                            }
                            continue
                        }
                        let emitted = if choice == nil { ObjectShape(references, value, valueAnchor) }
                                      else { ObjectShape(references, arm, union.Anchor, nullableChoice: choice) }
                        if LosesSharedEventData(shared, sharedExtras, emitted, armClosed) {
                            return true
                        }
                    }
                }
            } else if LosesSharedEventData(shared, sharedExtras, payload, closesExtras) {
                return true
            }
        }
        return false
    }

    private func LosesSharedEventData(shared ObjectShape, sharedExtras bool, payload ObjectShape, closesExtras bool) bool {
        if sharedExtras && !closesExtras && !payload.HasExtensionData {
            return true
        }
        for field, schema in shared.Fields {
            if !payload.Fields.TryGetValue(field, out let member) {
                if !payload.HasExtensionData {
                    return true
                }
            } else if shared.ConflictingFields.Contains(field) ||
                      !shared.EquivalentField(schema, shared.Anchors[field], member, payload.Anchors[field]) {
                return true
            }
        }
        return false
    }

    private func SharedUnionPayload(
        site JsonElement, siteAnchor JsonElement?, unionSchema JsonElement, arm JsonElement, armAnchor JsonElement?
    ) ObjectShape? {
        let shared = ObjectShape(references, site, siteAnchor, unionSchema)
        if shared.Fields.Count == 0 && shared.Required.Count == 0 &&
           shared.Additional.ValueKind == JsonValueKind.Undefined && !shared.HasPatternValues {
            return nil
        }
        shared.Include(arm, armAnchor)
        return shared
    }

    // Prove that no object arm can supply extra keys. An unsupported or cyclic
    // arm is not evidence of closure; this does not validate the schema.
    private func ExcludesExtraObjectKeys(
        schema JsonElement, inheritedAnchor JsonElement?, active HashSet[(JsonElement, JsonElement?)]
    ) bool {
        if schema.ValueKind == JsonValueKind.False {
            return true
        }
        let anchor = references.UpdateDynamicAnchor(schema, inheritedAnchor)
        let position = (schema, anchor)
        if schema.ValueKind != JsonValueKind.Object || !active.Add(position) {
            return false
        }
        try {
            let type = Field(schema, "type")
            if NonObjectType(type) || (type.ValueKind == JsonValueKind.Array && type.EnumerateArray().All(NonObjectType)) {
                return true
            }
            if Field(schema, "additionalProperties").ValueKind == JsonValueKind.False &&
               Field(schema, "patternProperties").ValueKind == JsonValueKind.Undefined {
                return true
            }
            let reference = ReferenceKeyword(schema)
            if reference != "" && ExcludesExtraObjectKeys(Target(references, schema, reference, anchor), anchor, active) {
                return true
            }
            for keyword in []string{"allOf", "anyOf", "oneOf"} {
                let parts = Field(schema, keyword)
                if parts.ValueKind != JsonValueKind.Array {
                    continue
                }
                if keyword == "allOf" && parts.EnumerateArray().Any(part -> ExcludesExtraObjectKeys(part, anchor, active)) {
                    return true
                }
                if keyword != "allOf" && parts.EnumerateArray().All(part -> ExcludesExtraObjectKeys(part, anchor, active)) {
                    return true
                }
            }
            return false
        } finally {
            let _ = active.Remove(position)
        }
    }

    private func NonObjectType(type JsonElement) bool {
        return type.ValueKind == JsonValueKind.String &&
               type.GetString() is "null" or "array" or "string" or "integer" or "number" or "boolean"
    }

    private func Union(
        root JsonElement, name string, cases SortedDictionary[string, JsonElement], envelopeShape ObjectShape?,
        site JsonElement = default(JsonElement), siteAnchor JsonElement? = nil,
        unionSchema JsonElement = default(JsonElement), caseAnchor JsonElement? = nil,
        dataAnchors Dictionary[string, JsonElement?]? = nil, rawPayloads HashSet[string]? = nil
    ) {
        Reserve("Unknown$name")
        Reserve(name + "Converter")
        let events = envelopeShape != nil
        let key = if events { "Type" } else { "Kind" }
        let arg = if events { "envelope SessionEventEnvelope" } else { "kind string" }
        let variants = SortedDictionary[string, string](StringComparer.Ordinal)
        let payloads = Dictionary[string, string](StringComparer.Ordinal)
        let nullablePayloads = HashSet[string](StringComparer.Ordinal)
        for tag, schema in cases {
            let anchor = if let anchors = dataAnchors { anchors.GetValueOrDefault(tag) } else { caseAnchor }
            let raw = rawPayloads?.Contains(tag) == true
            if events && !raw && AllowsNull(references, schema, anchor) {
                let _ = nullablePayloads.Add(tag)
            }
            let stem = Identifier(tag)
            let candidate = if events { stem + "Event" } else { name + stem }
            let variant = if names.Contains(candidate) || Field(Field(root, "definitions"), candidate).ValueKind != JsonValueKind.Undefined {
                candidate + "Variant"
            } else {
                candidate
            }
            let payload = if raw { "JsonElement" } else if events { stem + "Data" } else { variant + "Payload" }
            if !raw {
                if let shared = SharedUnionPayload(site, siteAnchor, unionSchema, schema, anchor) {
                    Register(payload)
                    ObjectDto(root, payload, shared)
                } else {
                    let reference = ReferenceName(root, schema, anchor)
                    if reference == "" {
                        Emit(root, payload, schema, false, anchor)
                    } else {
                        payloads[tag] = reference
                    }
                }
            }
            let _ = payloads.TryAdd(tag, payload)
            Reserve(variant)
            variants.Add(tag, variant)
        }
        source.Line("@JsonConverter(typeof(${name}Converter))")
        source.Line("public sealed partial class $name {")
        if events {
            source.Line("    public let Envelope SessionEventEnvelope")
            source.Line("    public let Type string")
            source.Line("    internal init($arg, tag string) {\n        Envelope = envelope\n        Type = tag\n    }")
        } else {
            source.Line("    public let Kind string")
            source.Line("    internal init($arg) { Kind = kind }")
        }
        source.Line("}\n")
        for tag, variant in variants {
            let payload = payloads[tag]
            let dataType = if nullablePayloads.Contains(tag) { "$payload?" } else { payload }
            let prefix = if events { "$arg, " } else { "" }
            let value = if events { "envelope, ${Quote(tag)}" } else { Quote(tag) }
            let assignment = if rawPayloads?.Contains(tag) == true { "data.Clone()" } else { "data" }
            source.Line("public class $variant : $name {")
            source.Line("    public let Data $dataType")
            source.Line("    public init(${prefix}data $dataType) : base($value) { Data = $assignment }\n}\n")
        }
        source.Line("public class Unknown$name : $name {")
        source.Line("    public let RawData JsonElement")
        let unknownArg = if events { "envelope, envelope.Type" } else { "kind" }
        source.Line("    public init($arg, rawData JsonElement) : base($unknownArg) { RawData = rawData.Clone() }\n}\n")

        source.Line("public class ${name}Converter : JsonConverter[$name] {")
        source.Line("    public override func Read(ref reader Utf8JsonReader, typeToConvert Type, options JsonSerializerOptions) $name {")
        if events {
            source.Line("        let envelope = JsonSerializer.Deserialize(ref reader, $context.Default.SessionEventEnvelope) ?? throw JsonException()")
            source.Line("        let raw = envelope.Data")
            source.Line("        let tag = envelope.Type")
            source.Line("        if raw.ValueKind == JsonValueKind.Undefined { throw JsonException(\"Missing event data.\") }")
        } else {
            source.Line("        let raw = JsonElement.ParseValue(ref reader)")
            source.Line("        if raw.ValueKind != JsonValueKind.Object || !raw.TryGetProperty(\"kind\", out let kind) || kind.ValueKind != JsonValueKind.String {")
            source.Line("            throw JsonException(\"Missing kind.\")\n        }")
            source.Line("        let tag = kind.GetString()!!")
        }
        source.Line("        if string.IsNullOrEmpty(tag) { throw JsonException(\"Missing $key discriminator.\") }")
        let fallback = if events { "envelope" } else { "tag" }
        if variants.Count > 0 {
            source.Line("        return switch tag {")
            for tag, variant in variants {
                let prefix = if events { "envelope, " } else { "" }
                let read = if rawPayloads?.Contains(tag) == true { "raw" }
                           else { "ContractWire.Read(raw, $context.Default.${payloads[tag]})" }
                let data = if nullablePayloads.Contains(tag) { "if raw.ValueKind == JsonValueKind.Null { nil } else { $read }" } else { read }
                source.Line("            case ${Quote(tag)}: $variant($prefix$data)")
            }
            source.Line("            default: Unknown$name($fallback, raw)\n        }")
        } else {
            source.Line("        return Unknown$name($fallback, raw)")
        }
        source.Line("    }")
        source.Line("    public override func Write(writer Utf8JsonWriter, value $name, options JsonSerializerOptions) {")
        if let shape = envelopeShape {
            source.Line("        let envelope = value.Envelope")
            source.Line("        let data = switch value {")
            for tag, variant in variants {
                let data = if rawPayloads?.Contains(tag) == true {
                    "item.Data"
                } else if nullablePayloads.Contains(tag) {
                    "if item.Data == nil { JsonElement.Parse(\"null\") } else { JsonSerializer.SerializeToElement(item.Data!!, $context.Default.${payloads[tag]}) }"
                } else {
                    "JsonSerializer.SerializeToElement(item.Data, $context.Default.${payloads[tag]})"
                }
                source.Line("            case item is $variant: $data")
            }
            source.Line("            case unknown is Unknown$name: unknown.RawData\n        }")
            let copy = List[string]()
            for wire in shape.Fields.Keys {
                let member = Identifier(wire)
                let expression = switch wire {
                    case "type": "value.Type"
                    case "data": "data"
                    default: "envelope.$member"
                }
                copy.Add("$member: $expression")
            }
            if shape.HasExtensionData {
                let member = shape.ExtensionDataMember()
                copy.Add("$member: envelope.$member")
            }
            source.Line("        let wire = SessionEventEnvelope{${string.Join(", ", copy)}}")
            source.Line("        JsonSerializer.Serialize(writer, wire, $context.Default.SessionEventEnvelope)")
        } else {
            source.Line("        switch value {")
            for tag, variant in variants {
                source.Line("            case item is $variant { ContractWire.WriteFlatUnion(writer, ${Quote(tag)}, item.Data, $context.Default.${payloads[tag]}) }")
            }
            source.Line("            case unknown is Unknown$name { writer.WriteRawValue(unknown.RawData.GetRawText()) }\n        }")
        }
        source.Line("    }\n}\n")
    }
}

internal data class KindUnionSite(Schema JsonElement, Anchor JsonElement?, Cases SortedDictionary[string, JsonElement], ThroughAllOf bool)

func ResolveDiscriminator(references ApiReferences, common ObjectShape, branch ObjectShape, name string) StringLiteralResolution {
    let sites = DiscriminatorSites(name, common).Concat(DiscriminatorSites(name, branch))
    return IntersectStringLiterals(references, sites, requireLiteral: true)
}

func RequireEventDiscriminator(result StringLiteralResolution, name string, path string) string {
    if let tag = result.Value {
        if tag != "" {
            return tag
        }
    }
    let reason = switch result.State {
        case StringLiteralState.Conflict: "conflicting"
        case StringLiteralState.Unsupported: "unsupported"
        default: "ambiguous"
    }
    throw InvalidDataException("$path: $reason discriminator '$name' (see #43); expected one supported nonempty string literal.")
}

func HasDiscriminatorMapConstraint(
    references ApiReferences, site JsonElement, inheritedAnchor JsonElement?, name string,
    skipChoice bool = false, requireReferences bool = true
) bool {
    let visited = HashSet[(JsonElement, JsonElement?)]()
    let pending = Stack[(JsonElement, JsonElement?)]()
    pending.Push((site, inheritedAnchor))
    while pending.TryPop(out let node) {
        let (schema, inherited) = node
        let anchor = references.UpdateDynamicAnchor(schema, inherited)
        if schema.ValueKind != JsonValueKind.Object || !visited.Add((schema, anchor)) {
            continue
        }
        let patterns = Field(schema, "patternProperties")
        let extra = Field(schema, "additionalProperties")
        // A named property exempts the tag from additionalProperties only at this exact schema site.
        if (patterns.ValueKind == JsonValueKind.Object &&
            patterns.EnumerateObject().Any(pattern -> PatternMayMatch(pattern.Name, name) && !AllowsAllPropertyValues(pattern.Value))) ||
           (!AllowsAllPropertyValues(extra) &&
            Field(Field(schema, "properties"), name).ValueKind == JsonValueKind.Undefined) {
            return true
        }
        for keyword in []string{"$$ref", "$$recursiveRef"} {
            if Field(schema, keyword).ValueKind == JsonValueKind.String {
                let target JsonElement? = if requireReferences { Target(references, schema, keyword, anchor) }
                                          else { TryTarget(references, schema, keyword, anchor) }
                if let resolved = target {
                    pending.Push((resolved, anchor))
                } else {
                    // Without resolution, inference cannot prove the tag is unconstrained.
                    return true
                }
            }
        }
        // Follow applicators on the same JSON object, not schemas for its member values.
        for keyword in []string{"allOf", "anyOf", "oneOf"} {
            let branches = Field(schema, keyword)
            if branches.ValueKind == JsonValueKind.Array &&
               !(skipChoice && keyword == "oneOf" && schema.Equals(site)) {
                for branch in branches.EnumerateArray() {
                    pending.Push((branch, anchor))
                }
            }
        }
        let condition = Field(schema, "if")
        let thenCase = Field(schema, "then")
        let elseCase = Field(schema, "else")
        if condition.ValueKind != JsonValueKind.Undefined &&
           (thenCase.ValueKind != JsonValueKind.Undefined || elseCase.ValueKind != JsonValueKind.Undefined) {
            pending.Push((condition, anchor))
            pending.Push((thenCase, anchor))
            pending.Push((elseCase, anchor))
        }
        pending.Push((Field(schema, "not"), anchor))
        for keyword in []string{"dependentSchemas", "dependencies"} {
            let branches = Field(schema, keyword)
            if branches.ValueKind == JsonValueKind.Object {
                for branch in branches.EnumerateObject() {
                    pending.Push((branch.Value, anchor))
                }
            }
        }
    }
    return false
}

func AllowsAllPropertyValues(schema JsonElement) bool ->
    (schema.ValueKind is JsonValueKind.True or JsonValueKind.Undefined) ||
    (schema.ValueKind == JsonValueKind.Object && schema.EnumerateObject().All(entry ->
        IsSchemaAnnotation(entry.Name) || (entry.Name is "contentEncoding" or "contentMediaType" or "contentSchema")))

func DiscriminatorSites(name string, shape ObjectShape) IEnumerable[(JsonElement, JsonElement?)] {
    if shape.Declarations.TryGetValue(name, out let declarations) {
        return declarations.Select(declaration -> (declaration.Item1, declaration.Item3))
    }
    return Enumerable.Empty[(JsonElement, JsonElement?)]()
}

func AddCase(cases SortedDictionary[string, JsonElement], tag string, node JsonElement) {
    if cases.ContainsKey(tag) {
        throw InvalidDataException("Duplicate discriminator '$tag'.")
    }
    cases.Add(tag, node)
}
