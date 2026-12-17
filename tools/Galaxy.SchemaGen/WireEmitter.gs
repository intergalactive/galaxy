package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text.Json

internal partial class WireEmitter {
    private let context string
    private let names HashSet[string]
    private let references ApiReferences
    private let registered SortedSet[string] = SortedSet[string](StringComparer.Ordinal)
    private let collections SortedSet[string] = SortedSet[string](StringComparer.Ordinal)
    private let expandingCollections HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let source Source = Source()

    internal init(context string, names HashSet[string], references ApiReferences) {
        this.context = context
        this.names = names
        this.references = references
        Reserve(context)
        source.Line("import System")
        source.Line("import System.Collections.Generic")
        source.Line("import System.Text.Json")
        source.Line("import System.Text.Json.Serialization\n")
    }

    internal func Finish() string {
        // gsgen 0.6.85 cannot parse a constructed generic in JsonSerializable.
        // Root collections used only inside converters through ordinary props.
        if collections.Count > 0 {
            Register("${context}Collections")
            source.Line("public partial class ${context}Collections {")
            let initializers = List[string]()
            for kind in collections {
                let field = "Item${initializers.Count.ToString(CultureInfo.InvariantCulture)}"
                source.Line("    public prop $field $kind?")
                initializers.Add("        $field = nil")
            }
            source.Line("    public init() {")
            source.Line(string.Join("\n", initializers))
            source.Line("    }\n}\n")
        }
        // gsgen 0.6.85 emits invalid fast-path calls for nullable converter-backed
        // properties. Generate explicit type metadata for both read and write.
        source.Line("@JsonSourceGenerationOptions(AllowOutOfOrderMetadataProperties = true,")
        source.Line("    GenerationMode = JsonSourceGenerationMode.Metadata, Converters = []Type{typeof(ContractRawJsonConverter)})")
        source.Line("@JsonSerializable(typeof(JsonElement))")
        for name in registered {
            source.Line("@JsonSerializable(typeof($name))")
        }
        source.Line("public partial class $context : JsonSerializerContext { }")
        return source.Finish()
    }

    private func Reserve(name string) {
        if !names.Add(name) {
            throw InvalidDataException("Duplicate generated type '$name'.")
        }
    }

    private func Register(name string) {
        Reserve(name)
        let _ = registered.Add(name)
    }

    internal func Definitions(root JsonElement) {
        for key in []string{"definitions", "$$defs"} {
            let definitions = Field(root, key)
            if definitions.ValueKind == JsonValueKind.Object {
                for item in definitions.EnumerateObject() {
                    if context == "SessionEventsJsonContext" && (item.Name == "SessionEvent" || item.Name == "SessionEventEnvelope") {
                        continue
                    }
                    Emit(root, Identifier(item.Name), item.Value)
                }
            }
        }
    }

    internal func Emit(root JsonElement, name string, node JsonElement, allowDefinitionReuse bool = false) {
        if allowDefinitionReuse && registered.Contains(name) && ReferenceName(root, node) == name {
            return
        }
        Register(name)
        let branch = ValueBranch(references, node)
        let schema = ResolveSchema(references, branch)
        if MixedAlternatives(references, schema) || MixedAlternatives(references, branch) {
            Scalar(name, schema, "JsonElement")
            return
        }
        if KindUnion(root, name, schema) {
            return
        }
        let shape = ObjectShape(references, branch)
        if shape.Fields.Count > 0 || shape.Additional.ValueKind == JsonValueKind.False {
            ObjectDto(root, name, shape)
        } else if shape.Additional.ValueKind == JsonValueKind.Object || SchemaType(schema) == "array" {
            let collection = CollectionType(root, name, schema, shape)
            let _ = collections.Add(collection)
            Scalar(name, schema, collection)
        } else {
            Scalar(name, schema, ComposedValueType(branch, schema, name))
        }
    }

    private func ObjectDto(root JsonElement, name string, shape ObjectShape) {
        let members = List[string]()
        let initializers = List[string]()
        let unique = HashSet[string](StringComparer.Ordinal)
        var order = 0
        for wire, field in shape.Fields {
            let member = Identifier(wire)
            if !unique.Add(member) {
                throw InvalidDataException("Duplicate generated property '$name.$member'.")
            }
            let required = shape.Required.Contains(wire)
            let schema = ResolveSchema(references, field)
            var kind = if shape.ConflictingAlternatives.Contains(wire) {
                "JsonElement"
            } else {
                MemberType(root, name + member, wire, field)
            }
            // Nullable optional values need three states, not Nullable<T>'s two.
            let optionalNull = !required && AllowsNull(schema)
            if optionalNull {
                if kind == "decimal" {
                    kind = "OptionalMoney"
                } else if Primitive(kind) {
                    kind = "JsonElement"
                } else if kind != "JsonElement" {
                    kind = OptionalReference("Optional$name$member", kind)
                }
            }
            let raw = kind == "JsonElement"
            let nullable = !raw && !optionalNull && (!required || AllowsNull(schema) || !Primitive(kind))
            let typeName = if nullable { "$kind?" } else { kind }
            let initial = if nullable { "nil" } else if kind == "string" { "\"\"" } else { "default($kind)" }
            members.Add("    @JsonPropertyName(${Quote(wire)})")
            members.Add("    @JsonPropertyOrder(${order.ToString(CultureInfo.InvariantCulture)})")
            if !required {
                let condition = if raw || optionalNull { "WhenWritingDefault" } else { "WhenWritingNull" }
                members.Add("    @JsonIgnore(Condition = JsonIgnoreCondition.$condition)")
            }
            members.Add("    public prop $member $typeName\n")
            let literal = StringLiteral(schema)
            let value = if required && kind == "string" && literal != "" { Quote(literal) } else { initial }
            initializers.Add("        $member = $value")
            order++
        }
        if shape.HasExtensionData {
            if !unique.Add("AdditionalProperties") {
                throw InvalidDataException("Duplicate generated property '$name.AdditionalProperties'.")
            }
            members.Add("    @JsonExtensionData")
            members.Add("    public prop AdditionalProperties Dictionary[string, JsonElement]\n")
            initializers.Add("        AdditionalProperties = Dictionary[string, JsonElement](StringComparer.Ordinal)")
        }
        // Ordinary classes inherit Object.ToString and have no DebuggerDisplay:
        // neither diagnostics path can enumerate x-secret properties.
        source.Line("public partial class $name {")
        for line in members {
            source.Line(line)
        }
        source.Line("    public init() {")
        for line in initializers {
            source.Line(line)
        }
        source.Line("    }\n}\n")
    }

    private func MemberType(root JsonElement, suggested string, wire string, field JsonElement) string {
        let branch = ValueBranch(references, field)
        let schema = ResolveSchema(references, branch)
        if wire == "sessionId" && Field(schema, "type").ValueKind == JsonValueKind.Undefined {
            return "string"
        }
        if Money(field, wire) || Money(schema, wire) {
            return "decimal"
        }
        if MixedAlternatives(references, schema) || MixedAlternatives(references, branch) {
            return "JsonElement"
        }
        let shape = ObjectShape(references, branch)
        let branchReference = ReferenceName(root, branch)
        let reference = if branchReference != "" { branchReference } else { ReferenceName(root, field) }
        if shape.Fields.Count == 0 && (shape.Additional.ValueKind == JsonValueKind.Object || SchemaType(schema) == "array") {
            // A recursive map/list needs its named wrapper at the recursive
            // edge, not an infinitely expanded generic type.
            if reference != "" && !expandingCollections.Add(reference) {
                return reference
            }
            let collection = CollectionType(root, suggested, schema, shape)
            let _ = expandingCollections.Remove(reference)
            return collection
        }
        if shape.Fields.Count > 0 || shape.Additional.ValueKind == JsonValueKind.False ||
           Field(schema, "x-extensible-enum").ValueKind == JsonValueKind.Array {
            if reference != "" {
                return reference
            }
            if shape.ConflictingAlternatives.Count > 0 {
                return "JsonElement"
            }
            Emit(root, suggested, branch)
            return suggested
        }
        return ComposedValueType(branch, schema, wire)
    }

    private func CollectionType(root JsonElement, suggested string, schema JsonElement, shape ObjectShape) string {
        let array = SchemaType(schema) == "array"
        let child = if array { Field(schema, "items") } else { shape.Additional }
        var item = MemberType(root, suggested + "Item", "", child)
        if item != "JsonElement" && AllowsNull(ResolveSchema(references, child)) {
            item += "?"
        }
        return if array { "List[$item]" } else { "Dictionary[string, $item]" }
    }

    // A nullable reference alone cannot distinguish a missing property from an
    // explicit null. A closed converter keeps gsgen metadata fully static.
    private func OptionalReference(name string, kind string) string {
        Register(name)
        Reserve(name + "Converter")
        if kind.Contains('[') {
            let _ = collections.Add(kind)
        }
        source.Line("@JsonConverter(typeof(${name}Converter))")
        source.Line("public struct $name {")
        source.Line("    public let Present bool")
        source.Line("    public let Value $kind?")
        source.Line("    public init(value $kind?) {\n        Present = true\n        Value = value\n    }\n}\n")
        source.Line("public class ${name}Converter : JsonConverter[$name] {")
        source.Line("    public override prop HandleNull bool -> true")
        source.Line("    public override func Read(ref reader Utf8JsonReader, typeToConvert Type, options JsonSerializerOptions) $name {")
        source.Line("        if reader.TokenType == JsonTokenType.Null { return $name(nil) }")
        source.Line("        return $name(JsonSerializer.Deserialize(ref reader, ContractWire.Info[$kind](options)))\n    }")
        source.Line("    public override func Write(writer Utf8JsonWriter, value $name, options JsonSerializerOptions) {")
        source.Line("        if let item = value.Value {")
        source.Line("            JsonSerializer.Serialize(writer, item, ContractWire.Info[$kind](options))")
        source.Line("        } else {\n            writer.WriteNullValue()\n        }\n    }\n}\n")
        return name
    }

    // Only actual top-level definition targets have reusable emitted types.
    func ReferenceName(root JsonElement, schema JsonElement) string {
        let reference = Field(schema, "$$ref")
        if reference.ValueKind != JsonValueKind.String || HasShapeSiblings(schema) {
            return ""
        }
        let target = Target(references, schema, reference)
        for key in []string{"definitions", "$$defs"} {
            let definitions = Field(root, key)
            if definitions.ValueKind == JsonValueKind.Object {
                for entry in definitions.EnumerateObject() {
                    if entry.Value.Equals(target) {
                        return Identifier(entry.Name)
                    }
                }
            }
        }
        return ""
    }

    // A scalar definition is a named DTO, not a one-property wire object.
    private func Scalar(name string, schema JsonElement, kind string) {
        Reserve(name + "Converter")
        source.Line("@JsonConverter(typeof(${name}Converter))")
        source.Line("public partial class $name {")
        let values = Field(schema, "x-extensible-enum")
        if values.ValueKind == JsonValueKind.Array {
            let constants = HashSet[string](StringComparer.Ordinal)
            for value in values.EnumerateArray() {
                let wire = value.GetString()!!
                let member = Identifier(wire)
                let constant = if member == "Value" || member == name { "Known$member" } else { member }
                if !constants.Add(constant) {
                    throw InvalidDataException("Duplicate open enum constant '$name.$constant'.")
                }
                source.Line("    public const $constant string = ${Quote(wire)}")
            }
        }
        source.Line("    public prop Value $kind")
        source.Line("    public init(value $kind) { Value = value }\n}\n")
        source.Line("public class ${name}Converter : JsonConverter[$name] {")
        if kind == "JsonElement" {
            source.Line("    public override prop HandleNull bool -> true")
        }
        source.Line("    public override func Read(ref reader Utf8JsonReader, typeToConvert Type, options JsonSerializerOptions) $name {")
        let read = switch kind {
            case "string": "reader.GetString() ?? throw JsonException()"
            case "bool": "reader.GetBoolean()"
            case "decimal": "reader.GetDecimal()"
            case "int64": "reader.GetInt64()"
            case "uint64": "reader.GetUInt64()"
            case "float64": "reader.GetDouble()"
            case "JsonElement": "JsonElement.ParseValue(ref reader)"
            default: "JsonSerializer.Deserialize(ref reader, ContractWire.Info[$kind](options)) ?? throw JsonException()"
        }
        source.Line("        return $name($read)\n    }")
        source.Line("    public override func Write(writer Utf8JsonWriter, value $name, options JsonSerializerOptions) {")
        if kind == "JsonElement" {
            source.Line("        if value == nil || value.Value.ValueKind == JsonValueKind.Undefined {")
            source.Line("            writer.WriteNullValue()\n            return\n        }")
        }
        if !Primitive(kind) && kind != "JsonElement" {
            source.Line("        JsonSerializer.Serialize(writer, value.Value, ContractWire.Info[$kind](options))\n    }\n}\n")
            return
        }
        let write = switch kind {
            case "string": "WriteStringValue(value.Value)"
            case "bool": "WriteBooleanValue(value.Value)"
            case "JsonElement": "WriteRawValue(value.Value.GetRawText())"
            default: "WriteNumberValue(value.Value)"
        }
        source.Line("        writer.$write\n    }\n}\n")
    }
}

func HasShapeSiblings(schema JsonElement) bool {
    for key in []string{"type", "properties", "required", "additionalProperties", "allOf", "oneOf", "anyOf",
                       "items", "const", "enum", "format", "x-type", "x-extensible-enum"} {
        if Field(schema, key).ValueKind != JsonValueKind.Undefined {
            return true
        }
    }
    return false
}

func ValueBranch(references ApiReferences, node JsonElement) JsonElement {
    let branch = NonNullBranch(node)
    if !branch.Equals(node) {
        return branch
    }
    let resolved = ResolveSchema(references, node)
    return if HasShapeSiblings(node) { node } else {
        let nonNull = NonNullBranch(resolved)
        if nonNull.Equals(resolved) { node } else { nonNull }
    }
}

func ResolveSchema(references ApiReferences, node JsonElement) JsonElement {
    var schema = node
    let seen = HashSet[JsonElement]()
    var reference = Field(schema, "$$ref")
    while reference.ValueKind == JsonValueKind.String {
        if !seen.Add(schema) {
            throw InvalidDataException("Cyclic schema alias '${reference.GetString()}'.")
        }
        schema = Target(references, schema, reference)
        reference = Field(schema, "$$ref")
    }
    return schema
}

func MixedAlternatives(references ApiReferences, schema JsonElement) bool {
    for keyword in []string{"oneOf", "anyOf"} {
        let alternatives = Field(schema, keyword)
        if alternatives.ValueKind == JsonValueKind.Array {
            for branch in alternatives.EnumerateArray() {
                let resolved = ResolveSchema(references, branch)
                if SchemaType(resolved) != "object" && ObjectShape(references, branch).Fields.Count == 0 {
                    return true
                }
            }
        }
    }
    return false
}

func Primitive(kind string) bool {
    return kind == "string" || kind == "bool" || kind == "int64" || kind == "uint64" || kind == "decimal" || kind == "float64"
}

func AllowsNull(schema JsonElement) bool {
    if Text(schema, "type") == "null" {
        return true
    }
    for keyword in []string{"oneOf", "anyOf"} {
        let branches = Field(schema, keyword)
        if branches.ValueKind == JsonValueKind.Array {
            for branch in branches.EnumerateArray() {
                if Text(branch, "type") == "null" {
                    return true
                }
            }
        }
    }
    let types = Field(schema, "type")
    if types.ValueKind == JsonValueKind.Array {
        for value in types.EnumerateArray() {
            if value.GetString() == "null" {
                return true
            }
        }
    }
    return false
}

func NonNullBranch(schema JsonElement) JsonElement {
    for keyword in []string{"oneOf", "anyOf"} {
        let branches = Field(schema, keyword)
        if branches.ValueKind == JsonValueKind.Array && branches.GetArrayLength() == 2 {
            for i in 0 ... 2 {
                if Text(branches[i], "type") == "null" {
                    return branches[1 - i]
                }
            }
        }
    }
    return schema
}

func SchemaType(schema JsonElement) string {
    let types = Field(schema, "type")
    if types.ValueKind == JsonValueKind.Array && types.GetArrayLength() == 2 && AllowsNull(schema) {
        return if types[0].GetString() == "null" { types[1].GetString()!! } else { types[0].GetString()!! }
    }
    return Text(schema, "type")
}

func Money(schema JsonElement, wire string) bool {
    return wire == "costUsd" || wire == "maxSessionCostUsd" || Text(schema, "x-type") == "decimal" ||
        Text(schema, "x-type") == "money" || Text(schema, "format") == "decimal" || Text(schema, "format") == "money" ||
        Field(schema, "x-money").ValueKind == JsonValueKind.True || Field(schema, "money").ValueKind == JsonValueKind.True
}

func ValueType(schema JsonElement, wire string) string {
    if Money(schema, wire) {
        return "decimal"
    }

    if Field(schema, "x-extensible-enum").ValueKind == JsonValueKind.Array || StringLiteral(schema) != "" {
        return "string"
    }
    if Text(schema, "format") == "uint64" || Text(schema, "x-type") == "uint64" {
        return "uint64"
    }
    if Text(schema, "format") == "int64" || Text(schema, "x-type") == "int64" {
        return "int64"
    }
    return switch SchemaType(schema) {
        case "integer": "int64"
        case "number": "float64"
        case "string": "string"
        case "boolean": "bool"
        default: "JsonElement"
    }
}

func ComposedValueType(site JsonElement, target JsonElement, wire string) string {
    let authored = ValueType(site, wire)
    return if authored == "JsonElement" { ValueType(target, wire) } else { authored }
}
