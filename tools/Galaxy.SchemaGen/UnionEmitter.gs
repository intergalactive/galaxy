package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json

internal partial class WireEmitter {
    private func KindUnion(root JsonElement, name string, site JsonElement, anchor JsonElement?) bool {
        if let choice = FindKindUnion(site, anchor) {
            Union(root, name, choice.Cases, nil, caseAnchor: choice.Anchor)
            return true
        }
        return false
    }

    private func FindKindUnion(site JsonElement, inheritedAnchor JsonElement?) KindUnionSite? {
        let (schema, anchor) = FollowSchema(references, site, inheritedAnchor)
        if IsRawJson(schema) {
            return nil
        }
        let alternatives = Field(schema, "oneOf")
        if alternatives.ValueKind != JsonValueKind.Array {
            return nil
        }
        let cases = SortedDictionary[string, JsonElement](StringComparer.Ordinal)
        for arm in alternatives.EnumerateArray() {
            let branch = ObjectShape(references, arm, anchor, opaqueRaw: true)
            let tag = WireLiteral(branch.Fields["kind"], branch.Anchors.GetValueOrDefault("kind")).Value
            if tag == nil || !cases.TryAdd(tag, arm) {
                throw InvalidDataException("A discriminator outside the schema authoring profile reached code generation.")
            }
        }
        return KindUnionSite(anchor, cases)
    }

    internal func Events(root JsonElement, publicCases SortedDictionary[string, PublicEventCase]) {
        Definitions(root)
        let (envelope, _, _) = SpecialEventDefinition(root, "SessionEventEnvelope")
        if (DeclaredTypes.ForWire(references, envelope, nil) & DeclaredTypes.Object) == 0 {
            throw InvalidDataException("SessionEventEnvelope must admit objects.")
        }
        Register("SessionEventEnvelope")
        let shape = ObjectShape(references, envelope, unconditionalOnly: true, opaqueRaw: true)
        // Historical payload maps have no dispatch schema; retain their envelope defaults.
        let (dispatch, _, _) = SpecialEventDefinition(root, "SessionEvent")
        let defaults = EventEnvelopeDefaults()
        let hasDispatch = HasEventDispatch(root, dispatch, envelope)
        if !hasDispatch {
            for field in defaults.EnumerateObject() {
                let _ = shape.Fields.TryAdd(field.Name, field.Value)
            }
        }
        for field in []string{"type", "data"} {
            shape.Fields[field] = defaults.GetProperty(field)
            let _ = shape.ConflictingFields.Remove(field)
            let _ = shape.Anchors.Remove(field)
            if !hasDispatch {
                let _ = shape.Required.Add(field)
            }
        }
        // The live writer's canonical order is independent of historical schema member order.
        let fields = Dictionary[string, JsonElement](shape.Fields, StringComparer.Ordinal)
        shape.Fields.Clear()
        for key in []string{"type", "data", "ephemeral", "agentId", "id", "timestamp", "parentId", "checkpoint"} {
            if fields.TryGetValue(key, out let field) {
                shape.Fields.Add(key, field)
            }
        }
        for (field, schema) in fields {
            let _ = shape.Fields.TryAdd(field, schema)
        }
        ObjectDto(root, "SessionEventEnvelope", shape)

        let cases = SortedDictionary[string, JsonElement](StringComparer.Ordinal)
        let dataAnchors = Dictionary[string, JsonElement?](StringComparer.Ordinal)
        let rawPayloads = HashSet[string](StringComparer.Ordinal)
        let variantFields = Dictionary[string, EventVariantEnvelope](StringComparer.Ordinal)
        for tag, found in publicCases {
            cases.Add(tag, found.Payload)
            dataAnchors.Add(tag, found.Anchor)
            let (branch, anchor) = ValueBranch(references, found.Payload, found.Anchor)
            if IsRawJson(ResolveSchema(references, branch, anchor)) {
                let _ = rawPayloads.Add(tag)
            }
            if found.Envelope.ValueKind != JsonValueKind.Undefined {
                let declared = ObjectShape(references, found.Envelope, unconditionalOnly: true, opaqueRaw: true)
                let own = ObjectShape(references, default(JsonElement), opaqueRaw: true)
                for wire, field in declared.Fields {
                    if !shape.Fields.ContainsKey(wire) {
                        own.Fields.Add(wire, field)
                        own.Anchors.Add(wire, declared.Anchors.GetValueOrDefault(wire))
                    }
                }
                let variant = ResolveSchema(references, found.Envelope)
                let ownSite = EventVariantProperties(references, variant, envelope)
                let extras = (Field(variant, "additionalProperties").ValueKind is JsonValueKind.True or JsonValueKind.Object) ||
                             (Field(ownSite, "additionalProperties").ValueKind is JsonValueKind.True or JsonValueKind.Object)
                if own.Fields.Count > 0 || extras {
                    own.Required.UnionWith(declared.Required)
                    variantFields.Add(tag, EventVariantEnvelope(own, extras))
                }
            }
        }
        Register("SessionEvent")
        Union(root, "SessionEvent", cases, shape, dataAnchors: dataAnchors, rawPayloads: rawPayloads, variantFields: variantFields)
    }

    private func Union(
        root JsonElement, name string, cases SortedDictionary[string, JsonElement], envelopeShape ObjectShape?,
        caseAnchor JsonElement? = nil,
        dataAnchors Dictionary[string, JsonElement?]? = nil, rawPayloads HashSet[string]? = nil,
        variantFields Dictionary[string, EventVariantEnvelope]? = nil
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
                let reference = ReferenceName(root, schema, anchor)
                if reference == "" {
                    Emit(root, payload, schema, false, anchor)
                } else {
                    payloads[tag] = reference
                }
            }
            let _ = payloads.TryAdd(tag, payload)
            Reserve(variant)
            variants.Add(tag, variant)
            let projection = variantFields?.GetValueOrDefault(tag)
            if projection != nil && projection.Named.Fields.Count > 0 {
                Register("${variant}Fields")
                ObjectDto(root, "${variant}Fields", projection.Named)
            }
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
            if let projection = variantFields?.GetValueOrDefault(tag) {
                let named = projection.Named.Fields.Count > 0
                let extras = projection.PreserveExtras
                if named { source.Line("    public let Fields ${variant}Fields") }
                if extras { source.Line("    public let AdditionalProperties Dictionary[string, JsonElement]") }
                let fieldsArg = if named { ", fields ${variant}Fields" } else { "" }
                let extraArg = if extras { ", additionalProperties Dictionary[string, JsonElement]" } else { "" }
                source.Line("    public init(${prefix}data $dataType$extraArg$fieldsArg) : base($value) {")
                source.Line("        Data = $assignment")
                if named { source.Line("        Fields = fields") }
                if extras { source.Line("        AdditionalProperties = additionalProperties") }
                source.Line("    }\n}\n")
            } else {
                source.Line("    public init(${prefix}data $dataType) : base($value) { Data = $assignment }\n}\n")
            }
        }
        source.Line("public class Unknown$name : $name {")
        source.Line("    public let RawData JsonElement")
        let unknownArg = if events { "envelope, envelope.Type" } else { "kind" }
        source.Line("    public init($arg, rawData JsonElement) : base($unknownArg) { RawData = rawData.Clone() }\n}\n")

        source.Line("public class ${name}Converter : JsonConverter[$name] {")
        let hasVariantExtras = variantFields?.Values.Any(projection -> projection.PreserveExtras) == true
        let sharedExtraMember = if envelopeShape != nil && envelopeShape.HasExtensionData { envelopeShape.ExtensionDataMember() } else { "" }
        let readVariantObject = variantFields?.Values.Any(projection -> projection.Named.Fields.Count > 0) == true ||
                                (hasVariantExtras && sharedExtraMember == "")
        let commonKeys = if envelopeShape != nil { string.Join(", ", envelopeShape.Fields.Keys.Select(Quote)) } else { "" }
        source.Line("    public override func Read(ref reader Utf8JsonReader, typeToConvert Type, options JsonSerializerOptions) $name {")
        if events {
            if readVariantObject {
                source.Line("        var eventReader = reader")
            }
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
                let projection = variantFields?.GetValueOrDefault(tag)
                let fields = if projection != nil && projection.Named.Fields.Count > 0 {
                    ", JsonSerializer.Deserialize(ref eventReader, $context.Default.${variant}Fields) ?? throw JsonException()"
                } else { "" }
                let extras = if projection != nil && projection.PreserveExtras {
                    if sharedExtraMember != "" {
                        let keys = string.Join(", ", projection.Named.Fields.Keys.Select(Quote))
                        ", TakeEventExtras(envelope, []string{$keys})"
                    } else {
                        let keys = string.Join(", ", envelopeShape!!.Fields.Keys.Concat(projection.Named.Fields.Keys).Select(Quote))
                        ", ReadEventExtras(eventReader, []string{$keys})"
                    }
                } else { "" }
                source.Line("            case ${Quote(tag)}: $variant($prefix$data$extras$fields)")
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
                source.Line("        var extra = envelope.$member")
                source.Line("        if extra.ContainsKey(\"__galaxyNonObjectiveContinuationCount\") || extra.ContainsKey(\"__galaxyOriginatingMessageId\") {")
                source.Line("            extra = Dictionary[string, JsonElement](extra, StringComparer.Ordinal)")
                source.Line("            let _ = extra.Remove(\"__galaxyNonObjectiveContinuationCount\")")
                source.Line("            let _ = extra.Remove(\"__galaxyOriginatingMessageId\")")
                source.Line("        }")
                copy.Add("$member: extra")
            }
            source.Line("        let wire = SessionEventEnvelope{${string.Join(", ", copy)}}")
            if (variantFields?.Count ?? 0) > 0 {
                let additional = variantFields!!
                source.Line("        switch value {")
                for tag, variant in variants {
                    if additional.TryGetValue(tag, out let projection) {
                        let fields = projection.Named
                        let keys = string.Join(", ", fields.Fields.Keys.Select(Quote))
                        source.Line("            case item is $variant {")
                        if projection.PreserveExtras && sharedExtraMember != "" {
                            source.Line("                wire.$sharedExtraMember = Dictionary[string, JsonElement](StringComparer.Ordinal)")
                        }
                        source.Line("                let common = JsonSerializer.SerializeToElement(wire, $context.Default.SessionEventEnvelope)")
                        let own = if fields.Fields.Count > 0 {
                            "JsonSerializer.SerializeToElement(item.Fields, $context.Default.${variant}Fields)"
                        } else { "default(JsonElement)" }
                        let extra = if projection.PreserveExtras { "item.AdditionalProperties" } else { "nil" }
                        source.Line("                WriteEventFields(writer, common, $own, []string{$keys}, []string{$commonKeys}, $extra)\n            }")
                    }
                }
                source.Line("            default { JsonSerializer.Serialize(writer, wire, $context.Default.SessionEventEnvelope) }\n        }")
            } else {
                source.Line("        JsonSerializer.Serialize(writer, wire, $context.Default.SessionEventEnvelope)")
            }
        } else {
            source.Line("        switch value {")
            for tag, variant in variants {
                source.Line("            case item is $variant { ContractWire.WriteFlatUnion(writer, ${Quote(tag)}, item.Data, $context.Default.${payloads[tag]}) }")
            }
            source.Line("            case unknown is Unknown$name { writer.WriteRawValue(unknown.RawData.GetRawText()) }\n        }")
        }
        source.Line("    }")
        if hasVariantExtras && sharedExtraMember != "" {
            source.Line("\n    private func TakeEventExtras(envelope SessionEventEnvelope, names []string) Dictionary[string, JsonElement] {")
            source.Line("        let extra = envelope.$sharedExtraMember")
            source.Line("        envelope.$sharedExtraMember = Dictionary[string, JsonElement](StringComparer.Ordinal)")
            source.Line("        for name in names { let _ = extra.Remove(name) }")
            source.Line("        return extra\n    }")
        } else if hasVariantExtras {
            source.Line("\n    private func ReadEventExtras(reader Utf8JsonReader, names []string) Dictionary[string, JsonElement] {")
            source.Line("        var copy = reader")
            source.Line("        let extra = Dictionary[string, JsonElement](StringComparer.Ordinal)")
            source.Line("        for member in JsonElement.ParseValue(ref copy).EnumerateObject() {")
            source.Line("            if Array.IndexOf(names, member.Name) < 0 { extra[member.Name] = member.Value }")
            source.Line("        }\n        return extra\n    }")
        }
        if (variantFields?.Count ?? 0) > 0 {
            source.Line("\n    private func WriteEventFields(writer Utf8JsonWriter, common JsonElement, own JsonElement,")
            source.Line("                                  names []string, sharedNames []string, extra Dictionary[string, JsonElement]?) {")
            source.Line("        writer.WriteStartObject()")
            source.Line("        for member in common.EnumerateObject() {")
            source.Line("            if Array.IndexOf(names, member.Name) < 0 {")
            source.Line("                writer.WritePropertyName(member.Name)")
            source.Line("                writer.WriteRawValue(member.Value.GetRawText())\n            }\n        }")
            source.Line("        if own.ValueKind == JsonValueKind.Object {")
            source.Line("            for member in own.EnumerateObject() {")
            source.Line("                writer.WritePropertyName(member.Name)")
            source.Line("                writer.WriteRawValue(member.Value.GetRawText())\n            }\n        }")
            source.Line("        if extra != nil {")
            source.Line("            for key, value in extra {")
            source.Line("                if Array.IndexOf(names, key) < 0 && Array.IndexOf(sharedNames, key) < 0 &&")
            source.Line("                   key != \"__galaxyNonObjectiveContinuationCount\" && key != \"__galaxyOriginatingMessageId\" {")
            source.Line("                    writer.WritePropertyName(key)")
            source.Line("                    writer.WriteRawValue(value.GetRawText())\n                }\n            }\n        }")
            source.Line("        writer.WriteEndObject()\n    }")
        }
        source.Line("}\n")
    }
}

internal data class EventVariantEnvelope(Named ObjectShape, PreserveExtras bool)
internal data class KindUnionSite(Anchor JsonElement?, Cases SortedDictionary[string, JsonElement])

func ResolveDiscriminator(references ApiReferences, common ObjectShape, branch ObjectShape, name string) StringLiteralResolution {
    let sites = DiscriminatorSites(name, common).Concat(DiscriminatorSites(name, branch))
    return IntersectStringLiterals(references, sites, requireLiteral: true)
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
        if MapConstrainsProperty(schema, name) {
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

func DiscriminatorSites(name string, shape ObjectShape) IEnumerable[(JsonElement, JsonElement?)] {
    if shape.Declarations.TryGetValue(name, out let declarations) {
        return declarations.Select(declaration -> (declaration.Item1, declaration.Item3))
    }
    return Enumerable.Empty[(JsonElement, JsonElement?)]()
}
