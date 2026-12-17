package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text.Json

internal partial class WireEmitter {
    private let context string
    private let names HashSet[string]
    private let registered SortedSet[string] = SortedSet[string](StringComparer.Ordinal)
    private let source Source = Source()

    internal init(context string, names HashSet[string]) {
        this.context = context
        this.names = names
        source.Line("import System")
        source.Line("import System.Collections.Generic")
        source.Line("import System.Text.Json")
        source.Line("import System.Text.Json.Serialization\n")
    }

    internal func Finish() string {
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

    private func Register(name string) {
        if !names.Add(name) {
            throw InvalidDataException("Duplicate generated type '$name'.")
        }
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

    internal func Emit(root JsonElement, name string, node JsonElement) {
        if registered.Contains(name) && ReferenceName(node) == name {
            return
        }
        Register(name)
        let schema = ResolveSchema(root, node)
        if KindUnion(root, name, schema) {
            return
        }
        let shape = ObjectShape(root, node)
        if IsObject(schema) || shape.Fields.Count > 0 {
            ObjectDto(root, name, shape)
        } else {
            Scalar(name, schema, ValueType(schema, name))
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
            let schema = ResolveSchema(root, field)
            var kind = MemberType(root, name + member, wire, field)
            // Nullable optional values need three states, not Nullable<T>'s two.
            let optionalMoney = !required && AllowsNull(schema) && kind == "decimal"
            if optionalMoney {
                kind = "OptionalMoney"
            } else if !required && AllowsNull(schema) {
                kind = "JsonElement"
            }
            let raw = kind == "JsonElement"
            let nullable = !raw && !optionalMoney && (!required || AllowsNull(schema) || !Primitive(kind))
            let typeName = if nullable { "$kind?" } else { kind }
            let initial = if nullable { "nil" } else if kind == "string" { "\"\"" } else { "default($kind)" }
            members.Add("    @JsonPropertyName(${Quote(wire)})")
            members.Add("    @JsonPropertyOrder(${order.ToString(CultureInfo.InvariantCulture)})")
            if !required {
                let condition = if raw || optionalMoney { "WhenWritingDefault" } else { "WhenWritingNull" }
                members.Add("    @JsonIgnore(Condition = JsonIgnoreCondition.$condition)")
            }
            members.Add("    public prop $member $typeName\n")
            let literal = Text(schema, "const")
            let value = if kind == "string" && literal != "" { Quote(literal) } else { initial }
            initializers.Add("        $member = $value")
            order++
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
        let schema = ResolveSchema(root, field)
        if wire == "sessionId" && Field(schema, "type").ValueKind == JsonValueKind.Undefined {
            return "string"
        }
        if Money(field, wire) || Money(schema, wire) {
            return "decimal"
        }
        if Text(schema, "type") == "array" {
            let item = MemberType(root, suggested + "Item", "", Field(schema, "items"))
            return "List[$item]"
        }
        if IsObject(schema) || Field(schema, "x-extensible-enum").ValueKind == JsonValueKind.Array {
            let reference = ReferenceName(field)
            if reference != "" {
                return reference
            }
            Emit(root, suggested, schema)
            return suggested
        }
        return ValueType(schema, wire)
    }

    // Only a direct definition pointer already has a named emitted type. A
    // pointer into an allOf/oneOf branch needs its own inline DTO.
    func ReferenceName(schema JsonElement) string {
        let pointer = Uri.UnescapeDataString(Text(schema, "$$ref"))
        let parts = pointer.Split('/')
        if parts.Length == 3 && parts[0] == "#" && (parts[1] == "definitions" || parts[1] == "$$defs") {
            return Identifier(parts[2].Replace("~1", "/").Replace("~0", "~"))
        }
        return ""
    }

    // A scalar definition is a named DTO, not a one-property wire object.
    private func Scalar(name string, schema JsonElement, kind string) {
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
            default: "JsonElement.ParseValue(ref reader)"
        }
        source.Line("        return $name($read)\n    }")
        source.Line("    public override func Write(writer Utf8JsonWriter, value $name, options JsonSerializerOptions) {")
        let write = switch kind {
            case "string": "WriteStringValue(value.Value)"
            case "bool": "WriteBooleanValue(value.Value)"
            case "JsonElement": "WriteRawValue(value.Value.GetRawText())"
            default: "WriteNumberValue(value.Value)"
        }
        source.Line("        writer.$write\n    }\n}\n")
    }
}

func ResolveSchema(root JsonElement, node JsonElement) JsonElement {
    var schema = node
    let seen = HashSet[string](StringComparer.Ordinal)
    while Text(schema, "$$ref") != "" {
        let pointer = Text(schema, "$$ref")
        if !seen.Add(pointer) {
            throw InvalidDataException("Cyclic schema alias '$pointer'.")
        }
        schema = Target(root, pointer)
    }
    return schema
}

func IsObject(schema JsonElement) bool {
    return Text(schema, "type") == "object" || Field(schema, "properties").ValueKind == JsonValueKind.Object ||
        Field(schema, "oneOf").ValueKind == JsonValueKind.Array || Field(schema, "allOf").ValueKind == JsonValueKind.Array ||
        Field(schema, "anyOf").ValueKind == JsonValueKind.Array
}

func Primitive(kind string) bool {
    return kind == "string" || kind == "bool" || kind == "int64" || kind == "uint64" || kind == "decimal" || kind == "float64"
}

func AllowsNull(schema JsonElement) bool {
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

func Money(schema JsonElement, wire string) bool {
    return wire == "costUsd" || wire == "maxSessionCostUsd" || Text(schema, "x-type") == "decimal" ||
        Text(schema, "x-type") == "money" || Text(schema, "format") == "decimal" || Text(schema, "format") == "money" ||
        Field(schema, "x-money").ValueKind == JsonValueKind.True || Field(schema, "money").ValueKind == JsonValueKind.True
}

func ValueType(schema JsonElement, wire string) string {
    if Money(schema, wire) {
        return "decimal"
    }
    if Field(schema, "x-extensible-enum").ValueKind == JsonValueKind.Array || Text(schema, "const") != "" {
        return "string"
    }
    if Text(schema, "format") == "uint64" || Text(schema, "x-type") == "uint64" {
        return "uint64"
    }
    if Text(schema, "format") == "int64" || Text(schema, "x-type") == "int64" {
        return "int64"
    }
    var kind = Text(schema, "type")
    let types = Field(schema, "type")
    if types.ValueKind == JsonValueKind.Array && types.GetArrayLength() == 2 && AllowsNull(schema) {
        kind = if types[0].GetString() == "null" { types[1].GetString()!! } else { types[0].GetString()!! }
    }
    return switch kind {
        case "integer": "int64"
        case "number": "float64"
        case "string": "string"
        case "boolean": "bool"
        default: "JsonElement"
    }
}
