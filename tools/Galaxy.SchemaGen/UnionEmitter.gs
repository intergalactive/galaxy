package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json

internal partial class WireEmitter {
    private func KindUnion(root JsonElement, name string, site JsonElement, anchor JsonElement?) bool {
        if let choice = FindKindUnion(site, anchor) {
            Union(root, name, choice.Cases, nil, caseAnchor: choice.Anchor, closedTypeUnion: choice.ClosedType)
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
        let closedType = Text(schema, "x-discriminator") == "type"
        let key = if closedType { "type" } else { "kind" }
        for arm in alternatives.EnumerateArray() {
            let (resolved, _) = FollowSchema(references, arm, anchor)
            let branch = ObjectShape(references, arm, anchor,
                unconditionalOnly: IsOpenObjectAlternatives(resolved), opaqueRaw: true)
            let tag = WireLiteral(branch.Fields[key], branch.Anchors.GetValueOrDefault(key)).Value
            if tag == nil || !cases.TryAdd(tag, arm) {
                throw InvalidDataException("A discriminator outside the schema authoring profile reached code generation.")
            }
        }
        return KindUnionSite(anchor, cases, closedType)
    }

    internal func Events(root JsonElement, catalog EventCatalog) {
        for tag, found in catalog.AllCases {
            let publicEvent = catalog.PublicCases.ContainsKey(tag)
            CheckEventPayloadTypes(catalog, tag, publicEvent, found.Payload, found.Anchor)
            if let declarations = found.Declarations {
                for (schema, _, anchor) in declarations {
                    if !schema.Equals(found.Payload) { CheckEventPayloadTypes(catalog, tag, publicEvent, schema, anchor) }
                }
            }
        }
        Definitions(root, catalog.VariantDefinitions)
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
        ObjectDto(root, "SessionEventEnvelope", shape, eventEnvelope: true)

        let cases = SortedDictionary[string, JsonElement](StringComparer.Ordinal)
        let dataAnchors = Dictionary[string, JsonElement?](StringComparer.Ordinal)
        let rawPayloads = HashSet[string](StringComparer.Ordinal)
        let variantFields = Dictionary[string, EventVariantEnvelope](StringComparer.Ordinal)
        for tag, found in catalog.PublicCases {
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
                let extras = EventVariantPreservesExtras(references, variant, envelope)
                if own.Fields.Count > 0 || extras {
                    own.Required.UnionWith(declared.Required)
                    variantFields.Add(tag, EventVariantEnvelope(own, extras))
                }
            }
        }
        Register("SessionEvent")
        Union(root, "SessionEvent", cases, shape, dataAnchors: dataAnchors, rawPayloads: rawPayloads,
            variantFields: variantFields, catalog: catalog)
    }

    private func CheckEventPayloadTypes(
        catalog EventCatalog, tag string, publicEvent bool, payload JsonElement, inheritedAnchor JsonElement?
    ) {
        let visited = HashSet[(JsonElement, JsonElement?)]()
        let pending = Stack[(JsonElement, JsonElement?, string)]()
        pending.Push((payload, inheritedAnchor, "data"))
        while pending.TryPop(out let node) {
            let (schema, inherited, path) = node
            let anchor = references.UpdateDynamicAnchor(schema, inherited)
            if schema.ValueKind != JsonValueKind.Object || IsRawJson(schema) || !visited.Add((schema, anchor)) { continue }
            let keyword = ReferenceKeyword(schema)
            if keyword != "" {
                let target = Target(references, schema, keyword, anchor)
                if catalog.VariantDefinitions.Contains(target) {
                    let reference = Text(schema, keyword)
                    throw InvalidDataException("Event '$tag' payload at '$path' references event record '$reference', which is not a payload type.")
                }
                pending.Push((target, anchor, path))
            }
            if publicEvent && FindKindUnion(schema, anchor) is KindUnionSite { ClosedType: false } {
                throw InvalidDataException("Event '$tag' payload at '$path' uses a kind-discriminated union, which event builders do not support.")
            }
            let properties = Field(schema, "properties")
            if properties.ValueKind == JsonValueKind.Object {
                for member in properties.EnumerateObject() {
                    pending.Push((member.Value, anchor, "$path.${member.Name}"))
                }
            }
            pending.Push((Field(schema, "items"), anchor, "${path}[]"))
            pending.Push((Field(schema, "additionalProperties"), anchor, "$path.*"))
            for composition in []string{"allOf", "oneOf", "anyOf"} {
                let alternatives = Field(schema, composition)
                if alternatives.ValueKind == JsonValueKind.Array {
                    for branch in alternatives.EnumerateArray() { pending.Push((branch, anchor, path)) }
                }
            }
        }
    }

    private func Union(
        root JsonElement, name string, cases SortedDictionary[string, JsonElement], envelopeShape ObjectShape?,
        caseAnchor JsonElement? = nil,
        dataAnchors Dictionary[string, JsonElement?]? = nil, rawPayloads HashSet[string]? = nil,
        variantFields Dictionary[string, EventVariantEnvelope]? = nil, catalog EventCatalog? = nil,
        closedTypeUnion bool = false
    ) {
        if !closedTypeUnion { Reserve("Unknown$name") }
        Reserve(name + "Converter")
        let events = envelopeShape != nil
        let key = if events || closedTypeUnion { "Type" } else { "Kind" }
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
                let reference = ReferenceName(schema, anchor)
                if reference == "" {
                    Emit(root, payload, schema, false, anchor)
                } else {
                    payloads[tag] = UseGeneratedType(reference)
                }
            }
            let _ = payloads.TryAdd(tag, payload)
            Reserve(variant)
            variants.Add(tag, variant)
            let projection = variantFields?.GetValueOrDefault(tag)
            // A payload builder cannot supply variant-owned envelope state.
            if events && projection == nil {
                let alwaysEph = catalog != nil && catalog.IsAlwaysEphemeral(tag)
                EmittedEvents.Add(EmittedEventInfo(tag, stem, variant, payloads[tag], alwaysEph))
            }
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
            source.Line("    private let rawData JsonElement")
            source.Line("    public prop RawData JsonElement {\n        get {\n            if hasRawData { return rawData }\n            return SerializeTypedData()\n        }\n    }")
            source.Line("    internal let hasRawData bool")
            source.Line("    internal init($arg, tag string, rawData JsonElement, hasRaw bool) {\n        Envelope = envelope\n        Type = tag\n        this.rawData = if hasRaw { rawData.Clone() } else { default(JsonElement) }\n        hasRawData = hasRaw\n    }")
            source.Line("    internal func SerializeTypedData() JsonElement {")
            source.Line("        return switch this {")
            for tag, variant in variants {
                let serialized = if rawPayloads?.Contains(tag) == true { "item.Data" }
                    else if nullablePayloads.Contains(tag) { "if item.Data == nil { JsonElement.Parse(\"null\") } else { JsonSerializer.SerializeToElement(item.Data!!, $context.Default.${payloads[tag]}) }" }
                    else { "JsonSerializer.SerializeToElement(item.Data, $context.Default.${payloads[tag]})" }
                source.Line("            case item is $variant: $serialized")
            }
            source.Line("            case unknown is Unknown$name: unknown.rawData\n        }\n    }")
            source.Line("    public func ToDataNode() JsonNode? -> EventDataTransform.Project(RawData)")
            source.Line("    shared {")
            source.Line("        public func FromEnvelope(envelope SessionEventEnvelope) $name -> ${name}Converter.Bind(envelope, default(JsonElement))")
            source.Line("    }")
            source.Line("    public func WithDataNode(node JsonNode?) $name -> WithRawData(ContractWire.ToJsonElement(node))")
            source.Line("    public func TransformData(transform Func[JsonNode?, JsonNode?]) $name {")
            source.Line("        if transform == nil { throw ArgumentNullException(\"transform\") }")
            source.Line("        return WithRawData(EventDataTransform.Apply(RawData, transform))\n    }")
            source.Line("    public func TransformDataObject(transform Action[JsonObject]) $name {")
            source.Line("        if transform == nil { throw ArgumentNullException(\"transform\") }")
            source.Line("        return TransformData(node -> {")
            source.Line("            if node == nil || !(node is JsonObject) { throw InvalidOperationException(\"Event '$$Type' data is not a JSON object.\") }")
            source.Line("            transform(node.AsObject())")
            source.Line("            return node")
            source.Line("        })\n    }")
            source.Line("    public func WithRawData(rawData JsonElement) $name {")
            source.Line("        let nextEnvelope = Envelope.CopyWithPayload(Type, rawData, \"rawData\")")
            source.Line("        let cloned = nextEnvelope.Data")
            source.Line("        return switch this {")
            for tag, variant in variants {
                let read = if rawPayloads?.Contains(tag) == true { "cloned" }
                           else { "ContractWire.ReadEventData(cloned, $context.Default.${payloads[tag]})" }
                let data = if nullablePayloads.Contains(tag) { "if cloned.ValueKind == JsonValueKind.Null { nil } else { $read }" } else { read }
                let projection = variantFields?.GetValueOrDefault(tag)
                let extras = if projection?.PreserveExtras == true { ", item.AdditionalProperties" } else { "" }
                let fields = if (projection?.Named.Fields.Count ?? 0) > 0 { ", item.Fields" } else { "" }
                let pattern = if extras != "" || fields != "" { "item" } else { "_" }
                source.Line("            case $pattern is $variant: $variant(nextEnvelope, $data$extras$fields, cloned)")
            }
            source.Line("            case unknown is Unknown$name: Unknown$name(nextEnvelope, cloned, if unknown.RawElement.ValueKind == JsonValueKind.Object { ContractWire.ReplacePropertyRaw(unknown.RawElement, \"data\", cloned) } else { JsonSerializer.SerializeToElement(nextEnvelope, $context.Default.SessionEventEnvelope) })\n        }\n    }")
        } else {
            source.Line("    public let $key string")
            source.Line("    internal init($arg) { $key = kind }")
            if closedTypeUnion {
                let tags = string.Join(" or ", variants.Keys.Select(Quote))
                source.Line("    shared {")
                source.Line("        public func IsKnownType(tag string) bool -> tag is $tags")
                source.Line("    }")
            }
            if closedTypeUnion && context == "SessionEventsJsonContext" {
                let _ = AssignmentUnions.Add(name)
                source.Line("    internal func ValidateRequiredAssigned(path string, visited HashSet[Object]) string? -> switch this {")
                for _, variant in variants {
                    source.Line("        case item is $variant: item.Data.ValidateRequiredAssigned(path, visited)")
                }
                source.Line("    }")
            }
        }
        source.Line("}\n")
        for tag, variant in variants {
            let payload = payloads[tag]
            let dataType = if nullablePayloads.Contains(tag) { "$payload?" } else { payload }
            let prefix = if events { "$arg, " } else { "" }
            let assignment = if rawPayloads?.Contains(tag) == true { "data.Clone()" } else { "data" }
            source.Line("public class $variant : $name {")
            source.Line("    public let Data $dataType")
            if events {
                let projection = variantFields?.GetValueOrDefault(tag)
                let named = (projection?.Named.Fields.Count ?? 0) > 0
                let extras = projection?.PreserveExtras == true
                if named { source.Line("    public let Fields ${variant}Fields") }
                if extras { source.Line("    public let AdditionalProperties Dictionary[string, JsonElement]") }
                let fieldsArg = if named { ", fields ${variant}Fields" } else { "" }
                let extraArg = if extras { ", additionalProperties Dictionary[string, JsonElement]" } else { "" }
                for fromWire in []bool{false, true} {
                    let access = if fromWire { "internal" } else { "public" }
                    let rawArg = if fromWire { ", rawData JsonElement" } else { "" }
                    let rawValue = if fromWire { "rawData, true" } else { "default(JsonElement), false" }
                    source.Line("    $access init(${prefix}data $dataType$extraArg$fieldsArg$rawArg) : base(envelope, ${Quote(tag)}, $rawValue) {")
                    source.Line("        Data = $assignment")
                    if named { source.Line("        Fields = fields") }
                    if extras { source.Line("        AdditionalProperties = additionalProperties") }
                    source.Line("    }")
                }
                source.Line("}\n")
            } else {
                source.Line("    public init(data $dataType) : base(${Quote(tag)}) { Data = $assignment }\n}\n")
            }
        }
        if !closedTypeUnion { source.Line("public class Unknown$name : $name {") }
        if events {
            source.Line("    public let RawElement JsonElement")
            source.Line("    public init($arg, rawData JsonElement) : base(envelope, envelope.Type, rawData, true) { RawElement = default(JsonElement) }")
            source.Line("    public init($arg, rawData JsonElement, rawElement JsonElement) : base(envelope, envelope.Type, rawData, true) { RawElement = if rawElement.ValueKind == JsonValueKind.Undefined { rawElement } else { rawElement.Clone() } }\n}\n")
        } else if !closedTypeUnion {
            source.Line("    public let RawData JsonElement")
            source.Line("    public init($arg, rawData JsonElement) : base(kind) { RawData = rawData.Clone() }\n}\n")
        }

        source.Line("public class ${name}Converter : JsonConverter[$name] {")
        let hasVariantExtras = variantFields?.Values.Any(projection -> projection.PreserveExtras) == true
        let sharedExtraMember = if envelopeShape != nil && envelopeShape.HasExtensionData { envelopeShape.ExtensionDataMember() } else { "" }
        let readVariantObject = variantFields?.Values.Any(projection -> projection.Named.Fields.Count > 0) == true ||
                                (hasVariantExtras && sharedExtraMember == "")
        let commonKeys = if envelopeShape != nil { string.Join(", ", envelopeShape.Fields.Keys.Select(Quote)) } else { "" }
        source.Line("    public override func Read(ref reader Utf8JsonReader, typeToConvert Type, options JsonSerializerOptions) $name {")
        if events {
            source.Line("        let rawRecord = JsonElement.ParseValue(ref reader)")
            source.Line("        let envelope = ContractWire.DeserializeWithSurrogateFallback(rawRecord.GetRawText(), $context.Default.SessionEventEnvelope)")
            source.Line("        if rawRecord.ValueKind != JsonValueKind.Object || !rawRecord.TryGetProperty(\"data\", out let raw) { throw JsonException(\"Missing event data.\") }")
            source.Line("        envelope.Data = raw")
            source.Line("        return Bind(envelope, rawRecord)\n    }")
            source.Line("    shared {")
            source.Line("    internal func Bind(envelope SessionEventEnvelope, rawRecord JsonElement) $name {")
            if readVariantObject {
                source.Line("        let record = if rawRecord.ValueKind == JsonValueKind.Object { rawRecord } else { JsonSerializer.SerializeToElement(envelope, $context.Default.SessionEventEnvelope) }")
            }
            if hasVariantExtras && sharedExtraMember != "" {
                source.Line("        let bound = if rawRecord.ValueKind == JsonValueKind.Undefined { envelope.CopyForRecord(envelope.Type, envelope.Data) } else { envelope }")
            }
            source.Line("        let raw = envelope.Data")
            source.Line("        let tag = envelope.Type")
            source.Line("        if raw.ValueKind == JsonValueKind.Undefined { throw JsonException(\"Missing event data.\") }")
        } else {
            let wireKey = if closedTypeUnion { "type" } else { "kind" }
            source.Line("        let raw = JsonElement.ParseValue(ref reader)")
            source.Line("        if raw.ValueKind != JsonValueKind.Object || !raw.TryGetProperty(\"$wireKey\", out let kind) || kind.ValueKind != JsonValueKind.String {")
            source.Line("            throw JsonException(\"Missing $wireKey.\")\n        }")
            source.Line("        let tag = kind.GetString()!!")
        }
        source.Line("        if string.IsNullOrEmpty(tag) { throw JsonException(\"Missing $key discriminator.\") }")
        let fallback = if events { "Unknown$name(envelope, raw, rawRecord)" }
                       else if closedTypeUnion { "throw JsonException(\"Unknown type discriminator.\")" }
                       else { "Unknown$name(tag, raw)" }
        if variants.Count > 0 {
            source.Line("        return switch tag {")
            for tag, variant in variants {
                let projection = variantFields?.GetValueOrDefault(tag)
                let prefix = if projection?.PreserveExtras == true && sharedExtraMember != "" { "bound, " }
                             else if events { "envelope, " } else { "" }
                let readerMethod = if events { "ReadEventData" } else { "Read" }
                let read = if rawPayloads?.Contains(tag) == true { "raw" }
                           else { "ContractWire.$readerMethod(raw, $context.Default.${payloads[tag]})" }
                let data = if nullablePayloads.Contains(tag) { "if raw.ValueKind == JsonValueKind.Null { nil } else { $read }" } else { read }
                let fields = if projection != nil && projection.Named.Fields.Count > 0 {
                    ", ContractWire.ReadEventData(record, $context.Default.${variant}Fields)"
                } else { "" }
                let extras = if projection != nil && projection.PreserveExtras {
                    if sharedExtraMember != "" {
                        let keys = string.Join(", ", projection.Named.Fields.Keys.Select(Quote))
                        ", TakeEventExtras(bound, []string{$keys}, rawRecord.ValueKind == JsonValueKind.Undefined)"
                    } else {
                        let keys = string.Join(", ", envelopeShape!!.Fields.Keys.Concat(projection.Named.Fields.Keys).Select(Quote))
                        ", ReadEventExtras(record, []string{$keys})"
                    }
                } else { "" }
                let suffix = if events { ", raw" } else { "" }
                let forbidden = if closedTypeUnion {
                    ForbiddenRequiredMembers(ResolveSchema(references, cases[tag], caseAnchor))
                } else { nil }
                let reserved = if closedTypeUnion { ReservedExtensionMembers(ResolveSchema(references, cases[tag], caseAnchor)) } else { nil }
                if forbidden != nil {
                    let present = string.Join(" && ", forbidden.Select(member -> "raw.TryGetProperty(${Quote(member)}, out _)"))
                    source.Line("            case ${Quote(tag)}: if $present { throw JsonException(\"Mutually exclusive members.\") } else { $variant($data) }")
                } else if reserved != nil {
                    let present = string.Join(" || ", reserved.Select(member -> "raw.TryGetProperty(${Quote(member)}, out _)"))
                    source.Line("            case ${Quote(tag)}: if $present { throw JsonException(\"Reserved attachment member.\") } else { $variant($data) }")
                } else {
                    source.Line("            case ${Quote(tag)}: $variant($prefix$data$extras$fields$suffix)")
                }
            }
            source.Line("            default: $fallback\n        }")
        } else {
            source.Line("        return $fallback")
        }
        source.Line("    }")
        if events {
            if hasVariantExtras && sharedExtraMember != "" {
                source.Line("\n    private func TakeEventExtras(envelope SessionEventEnvelope, names []string, copy bool) Dictionary[string, JsonElement] {")
                source.Line("        let extra = if copy { Dictionary[string, JsonElement](envelope.$sharedExtraMember, StringComparer.Ordinal) } else { envelope.$sharedExtraMember }")
                source.Line("        envelope.$sharedExtraMember = Dictionary[string, JsonElement](StringComparer.Ordinal)")
                source.Line("        for name in names { let _ = extra.Remove(name) }")
                source.Line("        return extra\n    }")
            } else if hasVariantExtras {
                source.Line("\n    private func ReadEventExtras(record JsonElement, names []string) Dictionary[string, JsonElement] {")
                source.Line("        let extra = Dictionary[string, JsonElement](StringComparer.Ordinal)")
                source.Line("        for member in record.EnumerateObject() {")
                source.Line("            if Array.IndexOf(names, member.Name) < 0 { extra[member.Name] = member.Value }")
                source.Line("        }\n        return extra\n    }")
            }
            source.Line("    }")
        }
        source.Line("    public override func Write(writer Utf8JsonWriter, value $name, options JsonSerializerOptions) {")
        if let shape = envelopeShape {
            source.Line("        if value is Unknown$name {")
            source.Line("            let unknown = cast[Unknown$name](value)")
            source.Line("            if unknown.RawElement.ValueKind != JsonValueKind.Undefined {")
            source.Line("                writer.WriteRawValue(ContractWire.PublicEventRecord(unknown.RawElement))")
            source.Line("                return")
            source.Line("            }")
            source.Line("        }")
            source.Line("        let envelope = value.Envelope")
            source.Line("        let data = value.RawData")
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
                copy.Add("$member: ContractWire.PublicEventExtensions(envelope.$member)")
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
                let field = if closedTypeUnion { ", \"type\"" } else { "" }
                let forbidden = if closedTypeUnion { ForbiddenRequiredMembers(ResolveSchema(references, cases[tag], caseAnchor)) } else { nil }
                let reserved = if closedTypeUnion { ReservedExtensionMembers(ResolveSchema(references, cases[tag], caseAnchor)) } else { nil }
                let exclusion = if forbidden != nil { ", []string{${string.Join(", ", forbidden.Select(Quote))}}" }
                    else if reserved != nil { ", reservedMembers: []string{${string.Join(", ", reserved.Select(Quote))}}" }
                    else { "" }
                source.Line("            case item is $variant { ContractWire.WriteFlatUnion(writer, ${Quote(tag)}, item.Data, $context.Default.${payloads[tag]}$field$exclusion) }")
            }
            if !closedTypeUnion { source.Line("            case unknown is Unknown$name { writer.WriteRawValue(unknown.RawData.GetRawText()) }") }
            source.Line("        }")
        }
        source.Line("    }")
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
            source.Line("            for key, value in ContractWire.PublicEventExtensions(extra) {")
            source.Line("                if Array.IndexOf(names, key) < 0 && Array.IndexOf(sharedNames, key) < 0 {")
            source.Line("                    writer.WritePropertyName(key)")
            source.Line("                    writer.WriteRawValue(value.GetRawText())\n                }\n            }\n        }")
            source.Line("        writer.WriteEndObject()\n    }")
        }
        source.Line("}\n")
    }
}

internal data class EventVariantEnvelope(Named ObjectShape, PreserveExtras bool)
internal data class KindUnionSite(Anchor JsonElement?, Cases SortedDictionary[string, JsonElement], ClosedType bool)

func ResolveDiscriminator(references ApiReferences, common ObjectShape, branch ObjectShape, name string) StringLiteralResolution {
    let sites = DiscriminatorSites(name, common).Concat(DiscriminatorSites(name, branch))
    return IntersectProtocolStringLiterals(references, sites)
}

func HasDiscriminatorMapConstraint(
    references ApiReferences, site JsonElement, inheritedAnchor JsonElement?, name string,
    skipChoice bool = false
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
                if let resolved = AssertionTarget(references, schema, keyword, anchor) {
                    pending.Push((resolved, anchor))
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
