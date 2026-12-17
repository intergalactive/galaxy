package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.IO
import System.Text.Json

internal partial class WireEmitter {
    private func KindUnion(root JsonElement, name string, schema JsonElement) bool {
        let alternatives = Field(schema, "oneOf")
        if alternatives.ValueKind != JsonValueKind.Array {
            return false
        }
        let cases = SortedDictionary[string, JsonElement](StringComparer.Ordinal)
        for branch in alternatives.EnumerateArray() {
            let kind = Discriminator(root, branch, "kind")
            if kind == "" {
                return false
            }
            AddCase(cases, kind, branch)
        }
        Union(root, name, cases, nil, nil)
        return true
    }

    internal func Events(root JsonElement, catalog EventCatalog) {
        Definitions(root)
        let definitions = if Field(root, "definitions").ValueKind == JsonValueKind.Object { Field(root, "definitions") } else { Field(root, "$$defs") }
        let envelope = Field(definitions, "SessionEventEnvelope")
        Register("SessionEventEnvelope")
        let shape = ObjectShape(root, envelope)
        // Earlier schema versions declared only type/data. Supply the common
        // envelope members for these documents without making them mandatory.
        using let defaults = JsonDocument.Parse(
            "{\"id\":{\"type\":\"string\"},\"timestamp\":{\"type\":\"string\"}," +
            "\"parentId\":{\"type\":[\"string\",\"null\"]},\"type\":{\"type\":\"string\"},\"data\":{}," +
            "\"ephemeral\":{\"type\":\"boolean\"},\"agentId\":{\"type\":\"string\"}}")
        for field in defaults.RootElement.EnumerateObject() {
            let _ = shape.Fields.TryAdd(field.Name, field.Value)
        }
        shape.Fields["data"] = defaults.RootElement.GetProperty("data")
        let _ = shape.Required.Add("type")
        let _ = shape.Required.Add("data")
        EnvelopeShape = shape
        ObjectDto(root, "SessionEventEnvelope", shape)

        Register("SessionEvent")
        Union(root, "SessionEvent", catalog.PublicCases, shape, catalog)
    }

    private func Union(root JsonElement, name string, cases SortedDictionary[string, JsonElement], envelopeShape ObjectShape?, catalog EventCatalog?) {
        let events = envelopeShape != nil
        let key = if events { "Type" } else { "Kind" }
        let arg = if events { "envelope SessionEventEnvelope" } else { "kind string" }
        let variants = SortedDictionary[string, string](StringComparer.Ordinal)
        let payloads = Dictionary[string, string](StringComparer.Ordinal)
        for tag, schema in cases {
            let stem = Identifier(tag)
            let candidate = if events { stem + "Event" } else { name + stem }
            let variant = if names.Contains(candidate) || Field(Field(root, "definitions"), candidate).ValueKind != JsonValueKind.Undefined {
                candidate + "Variant"
            } else {
                candidate
            }
            let payload = if events { stem + "Data" } else { variant + "Payload" }
            let reference = ReferenceName(schema)
            if reference == "" {
                Emit(root, payload, schema)
                payloads[tag] = payload
            } else {
                let _ = Target(root, Text(schema, "$$ref"))
                payloads[tag] = reference
            }
            if !names.Add(variant) {
                throw InvalidDataException("Duplicate generated variant '$variant'.")
            }
            variants.Add(tag, variant)
            if events {
                let alwaysEph = catalog != nil && catalog.IsAlwaysEphemeral(tag)
                EmittedEvents.Add(EmittedEventInfo(tag, stem, variant, payloads[tag], alwaysEph))
            }
        }
        source.Line("@JsonConverter(typeof(${name}Converter))")
        source.Line("public sealed partial class $name {")
        if let shape = envelopeShape {
            source.Line("    public let Envelope SessionEventEnvelope")
            source.Line("    public let Type string")
            source.Line("    internal let hasRawData bool")
            source.Line("    private let rawData JsonElement")
            source.Line("    public prop RawData JsonElement {\n        get {\n            if hasRawData { return rawData }\n            return SerializeTypedData()\n        }\n    }")
            source.Line("    internal init($arg, tag string, rawData JsonElement, hasRaw bool) {\n        Envelope = envelope\n        Type = tag\n        this.rawData = if hasRaw { rawData.Clone() } else { default(JsonElement) }\n        hasRawData = hasRaw\n    }")
            source.Line("    internal func SerializeTypedData() JsonElement {")
            source.Line("        return switch this {")
            for tag, variant in variants {
                source.Line("            case item is $variant: JsonSerializer.SerializeToElement(item.Data, $context.Default.${payloads[tag]})")
            }
            source.Line("            case unknown is Unknown$name: unknown.rawData\n        }\n    }")
            source.Line("    public func ToDataNode() JsonNode? -> ContractWire.ToJsonNode(RawData)")
            source.Line("    public func WithDataNode(node JsonNode?) $name -> WithRawData(ContractWire.ToJsonElement(node))")
            source.Line("    public func TransformData(transform Func[JsonNode?, JsonNode?]) $name {")
            source.Line("        ArgumentNullException.ThrowIfNull(transform)")
            source.Line("        return WithDataNode(transform(ToDataNode()))\n    }")
            source.Line("    public func TransformDataObject(transform Action[JsonObject]) $name {")
            source.Line("        ArgumentNullException.ThrowIfNull(transform)")
            source.Line("        let node = ToDataNode()")
            source.Line("        if node == nil || !(node is JsonObject) { throw InvalidOperationException(\"Event '$$Type' data is not a JSON object.\") }")
            source.Line("        let obj = node.AsObject()")
            source.Line("        transform(obj)")
            source.Line("        return WithDataNode(obj)\n    }")
            let copy = List[string]()
            for wire in shape.Fields.Keys {
                let member = Identifier(wire)
                let expression = switch wire {
                    case "type": "Type"
                    case "data": "cloned"
                    default: "Envelope.$member"
                }
                copy.Add("$member: $expression")
            }
            if shape.HasExtensionData {
                copy.Add("AdditionalProperties: Envelope.AdditionalProperties")
            }
            source.Line("    public func WithRawData(rawData JsonElement) $name {")
            source.Line("        let cloned = rawData.Clone()")
            source.Line("        let nextEnvelope = SessionEventEnvelope{${string.Join(", ", copy)}}")
            source.Line("        return switch this {")
            for tag, variant in variants {
                source.Line("            case _ is $variant: $variant(nextEnvelope, ContractWire.Read(cloned, $context.Default.${payloads[tag]}), cloned)")
            }
            source.Line("            case unknown is Unknown$name: Unknown$name(nextEnvelope, cloned, if unknown.RawElement.ValueKind == JsonValueKind.Object { ContractWire.ReplacePropertyRaw(unknown.RawElement, \"data\", cloned) } else { JsonSerializer.SerializeToElement(nextEnvelope, $context.Default.SessionEventEnvelope) })\n        }\n    }")
        } else {
            source.Line("    public let Kind string")
            source.Line("    internal init($arg) { Kind = kind }")
        }
        source.Line("}\n")
        for tag, variant in variants {
            let payload = payloads[tag]
            let prefix = if events { "$arg, " } else { "" }
            source.Line("public class $variant : $name {")
            source.Line("    public let Data $payload")
            if events {
                source.Line("    public init(${prefix}data $payload) : base(envelope, ${Quote(tag)}, envelope.Data, envelope.Data.ValueKind != JsonValueKind.Undefined) { Data = data }")
                source.Line("    public init(${prefix}data $payload, rawData JsonElement) : base(envelope, ${Quote(tag)}, rawData, true) { Data = data }\n}\n")
            } else {
                source.Line("    public init(${prefix}data $payload) : base(${Quote(tag)}) { Data = data }\n}\n")
            }
        }
        source.Line("public class Unknown$name : $name {")
        if events {
            source.Line("    public let RawElement JsonElement")
            source.Line("    public init($arg, rawData JsonElement) : base(envelope, envelope.Type, rawData, true) { RawElement = default(JsonElement) }")
            source.Line("    public init($arg, rawData JsonElement, rawElement JsonElement) : base(envelope, envelope.Type, rawData, true) { RawElement = rawElement.Clone() }\n}\n")
        } else {
            source.Line("    public let RawData JsonElement")
            source.Line("    public init($arg, rawData JsonElement) : base(kind) { RawData = rawData.Clone() }\n}\n")
        }

        source.Line("public class ${name}Converter : JsonConverter[$name] {")
        source.Line("    public override func Read(ref reader Utf8JsonReader, typeToConvert Type, options JsonSerializerOptions) $name {")
        if events {
            source.Line("        let rawRecord = JsonElement.ParseValue(ref reader)")
            source.Line("        let envelope = ContractWire.DeserializeWithSurrogateFallback(rawRecord.GetRawText(), $context.Default.SessionEventEnvelope)")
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
        if variants.Count > 0 {
            source.Line("        return switch tag {")
            for tag, variant in variants {
                if events {
                    source.Line("            case ${Quote(tag)}: $variant(envelope, ContractWire.Read(raw, $context.Default.${payloads[tag]}), raw)")
                } else {
                    source.Line("            case ${Quote(tag)}: $variant(ContractWire.Read(raw, $context.Default.${payloads[tag]}))")
                }
            }
            if events {
                source.Line("            default: Unknown$name(envelope, raw, rawRecord)\n        }")
            } else {
                source.Line("            default: Unknown$name(tag, raw)\n        }")
            }
        } else {
            if events {
                source.Line("        return Unknown$name(envelope, raw, rawRecord)")
            } else {
                source.Line("        return Unknown$name(tag, raw)")
            }
        }
        source.Line("    }")
        source.Line("    public override func Write(writer Utf8JsonWriter, value $name, options JsonSerializerOptions) {")
        if let shape = envelopeShape {
            source.Line("        if value is Unknown$name {")
            source.Line("            let unknown = cast[Unknown$name](value)")
            source.Line("            if unknown.RawElement.ValueKind != JsonValueKind.Undefined {")
            source.Line("                writer.WriteRawValue(unknown.RawElement.GetRawText())")
            source.Line("                return")
            source.Line("            }")
            source.Line("        }")
            source.Line("        let envelope = value.Envelope")
            source.Line("        let data = if value.hasRawData { value.RawData } else { value.SerializeTypedData() }")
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
                copy.Add("AdditionalProperties: envelope.AdditionalProperties")
            }
            source.Line("        let wire = SessionEventEnvelope{${string.Join(", ", copy)}}")
            source.Line("        JsonSerializer.Serialize(writer, wire, $context.Default.SessionEventEnvelope)")
        } else {
            source.Line("        switch value {")
            for tag, variant in variants {
                source.Line("            case item is $variant { JsonSerializer.Serialize(writer, item.Data, $context.Default.${payloads[tag]}) }")
            }
            source.Line("            case unknown is Unknown$name { writer.WriteRawValue(unknown.RawData.GetRawText()) }\n        }")
        }
        source.Line("    }\n}\n")
    }
}

func Discriminator(root JsonElement, branch JsonElement, name string) string {
    if ObjectShape(root, branch).Fields.TryGetValue(name, out let field) {
        return StringLiteral(ResolveSchema(root, field))
    }
    return ""
}

func StringLiteral(schema JsonElement) string {
    let values = Field(schema, "enum")
    if values.ValueKind == JsonValueKind.Array && values.GetArrayLength() == 1 && values[0].ValueKind == JsonValueKind.String {
        return values[0].GetString()!!
    }
    return Text(schema, "const")
}

func AddCase(cases SortedDictionary[string, JsonElement], tag string, node JsonElement) {
    if cases.ContainsKey(tag) {
        throw InvalidDataException("Duplicate discriminator '$tag'.")
    }
    cases.Add(tag, node)
}
