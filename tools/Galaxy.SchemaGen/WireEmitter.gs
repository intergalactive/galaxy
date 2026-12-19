package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text.Json

internal class EmittedPropertyInfo {
    internal let Wire string
    internal let Member string
    internal let BaseKind string
    internal let TypeName string
    internal let Required bool
    internal let ExtensibleEnumType string?
    internal let AllowsNull bool
    internal let IsNullableStringElement bool
    internal let IsValueType bool

    internal init(
        wire string,
        member string,
        baseKind string,
        typeName string,
        required bool,
        extensibleEnumType string?,
        allowsNull bool,
        isNullableStringElement bool,
        isValueType bool
    ) {
        Wire = wire
        Member = member
        BaseKind = baseKind
        TypeName = typeName
        Required = required
        ExtensibleEnumType = extensibleEnumType
        AllowsNull = allowsNull
        IsNullableStringElement = isNullableStringElement
        IsValueType = isValueType
    }
}

internal class EmittedObjectInfo {
    internal let Name string
    internal let Properties List[EmittedPropertyInfo] = List[EmittedPropertyInfo]()

    internal init(name string) {
        Name = name
    }
}

internal class EmittedEventInfo {
    internal let Tag string
    internal let Stem string
    internal let VariantName string
    internal let PayloadName string
    internal let AlwaysEphemeral bool

    internal init(tag string, stem string, variantName string, payloadName string, alwaysEphemeral bool) {
        Tag = tag
        Stem = stem
        VariantName = variantName
        PayloadName = payloadName
        AlwaysEphemeral = alwaysEphemeral
    }
}

internal partial class WireEmitter {
    private let context string
    private let names HashSet[string]
    private let references ApiReferences
    private let registered SortedSet[string] = SortedSet[string](StringComparer.Ordinal)
    private let referencedTypes SortedSet[string] = SortedSet[string](StringComparer.Ordinal)
    private let collections SortedSet[string] = SortedSet[string](StringComparer.Ordinal)
    private let expandingCollections HashSet[(JsonElement, JsonElement?)] = HashSet[(JsonElement, JsonElement?)]()
    private let activeNames Dictionary[(JsonElement, JsonElement?), string] = Dictionary[(JsonElement, JsonElement?), string]()
    private let inlineNames Dictionary[(JsonElement, JsonElement?), string] = Dictionary[(JsonElement, JsonElement?), string]()
    private let dtoShapes Dictionary[string, ObjectShape] = Dictionary[string, ObjectShape](StringComparer.Ordinal)
    private let bindSerialized HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let rawSessionIds HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let source Source = Source()
    internal let EmittedObjects Dictionary[string, EmittedObjectInfo] = Dictionary[string, EmittedObjectInfo](StringComparer.Ordinal)
    internal let EmittedScalars Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let OptionalReferenceKinds Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let EmittedEvents List[EmittedEventInfo] = List[EmittedEventInfo]()

    internal init(context string, names HashSet[string], references ApiReferences) {
        this.context = context
        this.names = names
        this.references = references
        Reserve(context)
        source.Line("import System")
        source.Line("import System.Collections.Generic")
        source.Line("import System.Text.Json")
        if context == "SessionEventsJsonContext" {
            source.Line("import System.Text.Json.Nodes")
        }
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
        let converterList = if context == "SessionEventsJsonContext" { ", typeof(ContractInt64Converter), typeof(ContractUInt64Converter)" } else { "" }
        source.Line("    GenerationMode = JsonSourceGenerationMode.Metadata, Converters = []Type{typeof(ContractRawJsonConverter)$converterList})")
        source.Line("@JsonSerializable(typeof(JsonElement))")
        for name in registered {
            source.Line("@JsonSerializable(typeof($name))")
        }
        source.Line("public partial class $context : JsonSerializerContext { }")
        for name in referencedTypes {
            if !registered.Contains(name) {
                throw InvalidDataException("'$context' references generated type '$name', but no declaration was emitted.")
            }
        }
        return source.Finish()
    }

    internal func Reserve(name string) {
        if !names.Add(name) {
            throw InvalidDataException("Duplicate generated type '$name'.")
        }
    }

    private func Register(name string) {
        Reserve(name)
        let _ = registered.Add(name)
    }

    private func UseGeneratedType(name string) string {
        let _ = referencedTypes.Add(name)
        return name
    }

    internal func Definitions(root JsonElement, eventVariants HashSet[JsonElement]? = nil) {
        for key in []string{"definitions", "$$defs"} {
            let definitions = Field(root, key)
            if definitions.ValueKind == JsonValueKind.Object {
                for item in definitions.EnumerateObject() {
                    if context == "SessionEventsJsonContext" &&
                       ((item.Name is "SessionEvent" or "SessionEventEnvelope" or "SessionEventWriterEnvelope") ||
                        EventMarkers(references, item.Value).Internal || eventVariants?.Contains(item.Value) == true) {
                        continue
                    }
                    Emit(root, Identifier(item.Name), item.Value)
                }
            }
        }
    }

    internal func BindsSerializedSession(name string) bool -> bindSerialized.Contains(name)
    internal func HasRawSessionId(name string) bool -> rawSessionIds.Contains(name)
    internal func DtoShape(name string) ObjectShape -> dtoShapes[name]

    internal func Emit(root JsonElement, name string, node JsonElement, allowDefinitionReuse bool = false, anchor JsonElement? = nil) {
        if allowDefinitionReuse && registered.Contains(name) && ReferenceName(root, node) == name {
            return
        }
        Register(name)
        let literal = ResolveStringLiteral(references, node, anchor)
        if literal.State is StringLiteralState.Conflict or StringLiteralState.Unsupported {
            Scalar(name, node, "JsonElement")
            return
        }
        if literal.State == StringLiteralState.Literal {
            Scalar(name, node, "string")
            return
        }
        let (branch, branchAnchor, projection) = ValueBranch(references, node, anchor)
        let (schema, schemaAnchor) = FollowSchema(references, branch, branchAnchor)
        let key = if projection != nil { (node, references.UpdateDynamicAnchor(node, anchor)) }
                  else { TypeKey(references, branch, branchAnchor) }
        if !activeNames.TryAdd(key, name) {
            throw InvalidDataException("Unable to allocate recursive generated type '$name'.")
        }
        try {
            if let choice = projection {
                let representation = ProjectedNumericRepresentation(references, node, anchor, branch, branchAnchor, schema, name)
                if representation != "" {
                    Scalar(name, schema, representation)
                } else if let shape = ProjectNullableObject(node, anchor, branch, branchAnchor, schema, choice) {
                    ObjectDto(root, name, shape)
                } else {
                    Scalar(name, schema, "JsonElement")
                }
                return
            }
            if MixedAlternatives(references, branch, branchAnchor) {
                Scalar(name, schema, "JsonElement")
                return
            }
            let types = DeclaredTypes.ForWire(references, branch, branchAnchor)
            let objectShape = (types & DeclaredTypes.Object) != 0
            let array = (types & ~DeclaredTypes.Null) == DeclaredTypes.Array
            if objectShape && KindUnion(root, name, branch, branchAnchor) {
                let _ = bindSerialized.Add(name)
                return
            }
            let shape = ObjectShape(references, branch, branchAnchor)
            if objectShape && shape.Fields.Count == 0 && shape.RequiresRawAdditional(SchemaType(schema)) {
                Scalar(name, schema, "JsonElement")
            } else if objectShape && (shape.Fields.Count > 0 || shape.Additional.ValueKind == JsonValueKind.False) {
                ObjectDto(root, name, shape)
            } else if array || (objectShape && shape.Additional.ValueKind == JsonValueKind.Object) {
                let collection = CollectionType(root, name, schema, schemaAnchor, shape, array)
                let _ = collections.Add(collection)
                Scalar(name, schema, collection)
            } else {
                let representation = NumericRepresentation(references, node, anchor, branch, branchAnchor, name)
                let kind = if representation != "" { representation }
                           else { ComposedValueType(branch, schema, types) }
                Scalar(name, schema, kind)
            }
        } finally {
            let _ = activeNames.Remove(key)
        }
    }

    private func ObjectDto(root JsonElement, name string, shape ObjectShape, eventEnvelope bool = false) {
        dtoShapes.Add(name, shape)
        if !shape.Fields.ContainsKey("sessionId") {
            let _ = bindSerialized.Add(name)
        }
        let objectInfo = EmittedObjectInfo(name)
        let members = List[string]()
        let initializers = List[string]()
        let symbols = GeneratedTypeNames(name)
        let trackAssignments = context == "SessionEventsJsonContext" && !eventEnvelope
        if eventEnvelope {
            symbols.ReserveMembers([]string{"persistenceOrigin", "CopyForRecord", "CopyWithPayload"})
            symbols.ReserveParameters("CopyForRecord", []string{"tag", "data"})
            symbols.ReserveParameters("CopyWithPayload", []string{"tag", "data", "parameter"})
        } else if trackAssignments {
            symbols.ReserveMembers([]string{"ValidateRequiredAssigned"})
            symbols.ReserveParameters("ValidateRequiredAssigned", []string{"path", "visited"})
            for wire in shape.Fields.Keys {
                if shape.Required.Contains(wire) {
                    let member = Identifier(wire)
                    symbols.ReserveMembers([]string{"_v_$member", "_has$member"})
                }
            }
        }
        if shape.HasExtensionData { let _ = symbols.Member(shape.ExtensionDataMember()) }
        var order = 0
        for wire, field in shape.Fields {
            let member = symbols.Member(Identifier(wire))
            let required = shape.Required.Contains(wire)
            let anchor = shape.Anchors.GetValueOrDefault(wire)
            let rawField = !(eventEnvelope && (wire is "type" or "data")) && shape.RequiresRawField(wire)
            let literal = if rawField { StringLiteralResolution(StringLiteralState.Absent, nil) }
                          else { ResolveStringLiteral(references, field, anchor) }
            let allowsNull = !rawField && literal.State != StringLiteralState.Literal && AllowsNull(references, field, anchor)
            var kind = if rawField {
                "JsonElement"
            } else {
                MemberType(root, name + member, wire, field, anchor, literal)
            }
            let origKind = kind
            let (nonNull, branchAnchor, _) = ValueBranch(references, field, anchor)
            let enumType = if origKind != "JsonElement" &&
                              Field(ResolveSchema(references, nonNull, branchAnchor), "x-extensible-enum").ValueKind == JsonValueKind.Array {
                origKind
            } else { nil }
            // Nullable optional values need three states, not Nullable<T>'s two.
            let optionalNull = !required && allowsNull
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
            if wire == "sessionId" {
                if raw {
                    let _ = rawSessionIds.Add(name)
                } else if kind != "string" {
                    let _ = bindSerialized.Add(name)
                }
            }
            let nullable = !raw && !optionalNull && (!required || allowsNull || !Primitive(kind))
            let typeName = if nullable { "$kind?" } else { kind }
            let isNullableStringElement = optionalNull && origKind == "string" && kind == "JsonElement"
            let isValueType = raw || optionalNull || (Primitive(kind) && kind != "string")
            objectInfo.Properties.Add(EmittedPropertyInfo(
                wire, member, kind, typeName, required, enumType, allowsNull, isNullableStringElement, isValueType
            ))
            let initial = if nullable { "nil" } else if kind == "string" { "\"\"" } else { "default($kind)" }
            let constant = literal.Value
            let value = if required && kind == "string" && constant != nil { Quote(constant) } else { initial }
            let trackAssigned = trackAssignments && required
            if trackAssigned {
                members.Add("    private var _v_$member $typeName")
                members.Add("    internal var _has$member bool")
            }
            members.Add("    @JsonPropertyName(${Quote(wire)})")
            members.Add("    @JsonPropertyOrder(${order.ToString(CultureInfo.InvariantCulture)})")
            if !required {
                let condition = if raw || optionalNull { "WhenWritingDefault" } else { "WhenWritingNull" }
                members.Add("    @JsonIgnore(Condition = JsonIgnoreCondition.$condition)")
            }
            if trackAssigned {
                members.Add("    public prop $member $typeName {\n        get -> _v_$member\n        set {\n            _v_$member = value\n            _has$member = true\n        }\n    }\n")
                initializers.Add("        _v_$member = $value")
                let assignedByDefault = if kind == "string" && constant != nil { "true" } else { "false" }
                initializers.Add("        _has$member = $assignedByDefault")
            } else {
                members.Add("    public prop $member $typeName\n")
                initializers.Add("        $member = $value")
            }
            order++
        }
        if shape.HasExtensionData {
            let member = shape.ExtensionDataMember()
            members.Add("    @JsonExtensionData")
            members.Add("    public prop $member Dictionary[string, JsonElement]\n")
            initializers.Add("        $member = Dictionary[string, JsonElement](StringComparer.Ordinal)")
        }
        // Ordinary classes inherit Object.ToString and have no DebuggerDisplay:
        // neither diagnostics path can enumerate x-secret properties.
        source.Line("public partial class $name {")
        if eventEnvelope {
            source.Line("    internal var persistenceOrigin SessionEventEnvelope? = nil")
            let copy = List[string]()
            for wire in shape.Fields.Keys {
                let member = Identifier(wire)
                let value = switch wire {
                    case "type": "tag"
                    case "data": "data"
                    default: "this.$member"
                }
                copy.Add("$member: $value")
            }
            if shape.HasExtensionData {
                let member = shape.ExtensionDataMember()
                copy.Add("$member: this.$member")
            }
            source.Line("    internal func CopyForRecord(tag string, data JsonElement) SessionEventEnvelope {")
            source.Line("        let copy = SessionEventEnvelope{${string.Join(", ", copy)}}")
            source.Line("        copy.persistenceOrigin = persistenceOrigin")
            source.Line("        return copy\n    }")
            source.Line("    internal func CopyWithPayload(tag string, data JsonElement, parameter string) SessionEventEnvelope {")
            source.Line("        if persistenceOrigin != nil { ContractValidation.RequireWriterPayload(tag, data, parameter) }")
            source.Line("        return CopyForRecord(tag, data.Clone())\n    }")
        }
        for line in members {
            source.Line(line)
        }
        source.Line("    public init() {")
        for line in initializers {
            source.Line(line)
        }
        source.Line("    }\n}\n")
        EmittedObjects[name] = objectInfo
    }

    private func MemberType(
        root JsonElement, suggested string, wire string, field JsonElement, anchor JsonElement?, literal StringLiteralResolution
    ) string {
        if literal.State is StringLiteralState.Conflict or StringLiteralState.Unsupported {
            return "JsonElement"
        }
        if literal.State == StringLiteralState.Literal {
            return "string"
        }
        let (branch, branchAnchor, projection) = ValueBranch(references, field, anchor)
        let (schema, schemaAnchor) = FollowSchema(references, branch, branchAnchor)
        if let choice = projection {
            let representation = ProjectedNumericRepresentation(references, field, anchor, branch, branchAnchor, schema, wire)
            if representation != "" {
                return representation
            }
            if ProjectNullableObject(field, anchor, branch, branchAnchor, schema, choice) == nil {
                return "JsonElement"
            }
            let key = (field, references.UpdateDynamicAnchor(field, anchor))
            if activeNames.TryGetValue(key, out let active) {
                return UseGeneratedType(active)
            }
            if inlineNames.TryGetValue(key, out let existing) {
                return UseGeneratedType(existing)
            }
            Emit(root, suggested, field, false, anchor)
            inlineNames.Add(key, suggested)
            return UseGeneratedType(suggested)
        }
        if MixedAlternatives(references, branch, branchAnchor) {
            return "JsonElement"
        }
        if wire == "sessionId" && Field(schema, "type").ValueKind == JsonValueKind.Undefined {
            return "string"
        }
        let representation = NumericRepresentation(references, field, anchor, branch, branchAnchor, wire)
        if representation != "" {
            return representation
        }
        let types = DeclaredTypes.ForWire(references, branch, branchAnchor)
        let objectShape = (types & DeclaredTypes.Object) != 0
        let array = (types & ~DeclaredTypes.Null) == DeclaredTypes.Array
        let shape = ObjectShape(references, branch, branchAnchor)
        if objectShape && shape.Fields.Count == 0 && shape.RequiresRawAdditional(SchemaType(schema)) {
            return "JsonElement"
        }
        let branchReference = ReferenceName(root, branch, branchAnchor)
        let reference = if branchReference != "" { branchReference } else { ReferenceName(root, field, anchor) }
        let key = TypeKey(references, branch, branchAnchor)
        if activeNames.TryGetValue(key, out let active) {
            return UseGeneratedType(active)
        }
        if inlineNames.TryGetValue(key, out let existing) {
            return UseGeneratedType(existing)
        }
        if array || (objectShape && shape.Fields.Count == 0 && shape.Additional.ValueKind == JsonValueKind.Object) {
            // A recursive map/list needs its named wrapper at the recursive
            // edge, not an infinitely expanded generic type.
            if !expandingCollections.Add(key) {
                if reference != "" {
                    return UseGeneratedType(reference)
                }
                Emit(root, suggested, branch, false, branchAnchor)
                inlineNames.Add(key, suggested)
                return UseGeneratedType(suggested)
            }
            let collection = CollectionType(root, suggested, schema, schemaAnchor, shape, array)
            let _ = expandingCollections.Remove(key)
            return collection
        }
        if (objectShape && (shape.Fields.Count > 0 || shape.Additional.ValueKind == JsonValueKind.False)) ||
           Field(schema, "x-extensible-enum").ValueKind == JsonValueKind.Array {
            if reference != "" {
                return UseGeneratedType(reference)
            }
            if shape.ConflictingAlternatives.Count > 0 && FindKindUnion(branch, branchAnchor) == nil {
                return "JsonElement"
            }
            Emit(root, suggested, branch, false, branchAnchor)
            inlineNames.Add(key, suggested)
            return UseGeneratedType(suggested)
        }
        return ComposedValueType(branch, schema, types)
    }

    private func ProjectNullableObject(
        site JsonElement, anchor JsonElement?, branch JsonElement, branchAnchor JsonElement?,
        schema JsonElement, choice NullableChoice
    ) ObjectShape? {
        let kind = SchemaType(schema)
        if (DeclaredTypes.ForWire(references, site, anchor, choice) & DeclaredTypes.Object) == 0 ||
           (kind != "" && kind != "object") || FindKindUnion(site, anchor) != nil || FindKindUnion(branch, branchAnchor) != nil ||
           MixedAlternatives(references, site, anchor, choice) || Primitive(ValueType(schema)) {
            return nil
        }
        let shape = ObjectShape(references, site, anchor, nil, choice)
        return if shape.Fields.Count > 0 ||
                  (shape.Additional.ValueKind == JsonValueKind.False && !shape.RequiresRawAdditional(kind)) { shape } else { nil }
    }

    private func CollectionType(root JsonElement, suggested string, schema JsonElement, anchor JsonElement?,
                                shape ObjectShape, array bool) string {
        let child = if array { Field(schema, "items") } else { shape.Additional }
        let childAnchor = if array { anchor } else { shape.AdditionalAnchor }
        let literal = ResolveStringLiteral(references, child, childAnchor)
        var item = MemberType(root, suggested + "Item", "", child, childAnchor, literal)
        if item != "JsonElement" && literal.State != StringLiteralState.Literal && AllowsNull(references, child, childAnchor) {
            // gsgen erases reference nullability within generic metadata.
            item = if Primitive(item) && item != "string" { "$item?" } else { OptionalReference(suggested + "NullableItem", item) }
        }
        return if array { "List[$item]" } else { "Dictionary[string, $item]" }
    }

    // A nullable reference alone cannot distinguish a missing property from an
    // explicit null. A closed converter keeps gsgen metadata fully static.
    private func OptionalReference(name string, kind string) string {
        Register(name)
        OptionalReferenceKinds.Add(name, kind)
        Reserve(name + "Converter")
        if kind == "string" || kind.Contains('[') {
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
    func ReferenceName(root JsonElement, schema JsonElement, anchor JsonElement? = nil) string {
        let keyword = ReferenceKeyword(schema)
        if keyword == "" || HasShapeSiblings(schema) {
            return ""
        }
        let active = references.UpdateDynamicAnchor(schema, anchor)
        let target = Target(references, schema, keyword, active)
        if references.AnchorPath(references.UpdateDynamicAnchor(target, nil)) !=
           references.AnchorPath(references.UpdateDynamicAnchor(target, active)) {
            return ""
        }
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
        let _ = bindSerialized.Add(name)
        Reserve(name + "Converter")
        EmittedScalars[name] = kind
        let symbols = GeneratedTypeNames(name)
        symbols.ReserveMembers([]string{"Value"})
        symbols.ReserveParameters("init", []string{"value"})
        source.Line("@JsonConverter(typeof(${name}Converter))")
        source.Line("public partial class $name {")
        let values = Field(schema, "x-extensible-enum")
        if values.ValueKind == JsonValueKind.Array {
            for value in values.EnumerateArray() {
                let wire = value.GetString()!!
                let member = Identifier(wire)
                let constant = symbols.Member(if member == "Value" || member == name { "Known$member" } else { member })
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
            case "int64": if context == "SessionEventsJsonContext" { "ContractValidation.ReadInt64(ref reader)" } else { "reader.GetInt64()" }
            case "uint64": if context == "SessionEventsJsonContext" { "ContractValidation.ReadUInt64(ref reader)" } else { "reader.GetUInt64()" }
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

func HasShapeSiblings(schema JsonElement, except string = "") bool {
    if HasPatternProperties(schema) {
        return true
    }
    for key in []string{"type", "properties", "required", "additionalProperties", "allOf", "oneOf", "anyOf",
                       "dependentSchemas", "dependencies",
                       "items", "const", "enum", "format", "x-type", "x-extensible-enum", "x-money", "money"} {
        if key != except && Field(schema, key).ValueKind != JsonValueKind.Undefined {
            return true
        }
    }
    return false
}

internal data class NullableChoice(Site JsonElement, Keyword string, Branch JsonElement)

func ValueBranch(references ApiReferences, node JsonElement, inheritedAnchor JsonElement?) (JsonElement, JsonElement?, NullableChoice?) {
    let nodeAnchor = references.UpdateDynamicAnchor(node, inheritedAnchor)
    var schema = node
    var anchor = nodeAnchor
    var hasEnclosingShape = false
    let seen = HashSet[(JsonElement, JsonElement?)]()
    while seen.Add((schema, anchor)) {
        if let choice = FindNullableChoice(references, schema, anchor) {
            let preserve = hasEnclosingShape || HasShapeSiblings(schema, choice.Keyword) || ReferenceKeyword(schema) != ""
            return (choice.Branch, anchor, if preserve { choice } else { nil })
        }
        hasEnclosingShape = hasEnclosingShape || HasShapeSiblings(schema)
        let keyword = ReferenceKeyword(schema)
        if keyword == "" {
            break
        }
        schema = Target(references, schema, keyword, anchor)
        anchor = references.UpdateDynamicAnchor(schema, anchor)
    }
    return (node, nodeAnchor, nil)
}

func TypeKey(references ApiReferences, site JsonElement, inheritedAnchor JsonElement?) (JsonElement, JsonElement?) {
    var schema = site
    var anchor = references.UpdateDynamicAnchor(schema, inheritedAnchor)
    // Follow bare aliases, not the reference inside the effective shape.
    // FollowSchema has already checked for alias cycles at the caller.
    while !HasShapeSiblings(schema) {
        let keyword = ReferenceKeyword(schema)
        if keyword == "" {
            break
        }
        schema = Target(references, schema, keyword, anchor)
        anchor = references.UpdateDynamicAnchor(schema, anchor)
    }
    return (schema, anchor)
}

func ReferenceKeyword(schema JsonElement) string {
    if Field(schema, "$$ref").ValueKind == JsonValueKind.String {
        return "$$ref"
    }
    return if Field(schema, "$$recursiveRef").ValueKind == JsonValueKind.String { "$$recursiveRef" } else { "" }
}

func FollowSchema(references ApiReferences, node JsonElement, inheritedAnchor JsonElement?) (JsonElement, JsonElement?) {
    var schema = node
    var anchor = references.UpdateDynamicAnchor(schema, inheritedAnchor)
    let seen = HashSet[(JsonElement, JsonElement?)]()
    var keyword = ReferenceKeyword(schema)
    while keyword != "" {
        if !seen.Add((schema, anchor)) {
            throw InvalidDataException("Cyclic schema alias '${Text(schema, keyword)}'.")
        }
        schema = Target(references, schema, keyword, anchor)
        anchor = references.UpdateDynamicAnchor(schema, anchor)
        keyword = ReferenceKeyword(schema)
    }
    return (schema, anchor)
}

func ResolveSchema(references ApiReferences, node JsonElement, anchor JsonElement? = nil) JsonElement {
    return FollowSchema(references, node, anchor).Item1
}

func MixedTypeArray(schema JsonElement) bool {
    let types = Field(schema, "type")
    if types.ValueKind == JsonValueKind.Array {
        var count = 0
        for kind in types.EnumerateArray() {
            if kind.GetString() != "null" {
                count++
                if count > 1 {
                    return true
                }
            }
        }
    }
    return false
}

func MixedAlternatives(references ApiReferences, schema JsonElement, anchor JsonElement?, choice NullableChoice? = nil) bool {
    return !ExplicitObject(references, schema, anchor, choice) &&
        HasMixedAlternatives(references, schema, anchor, HashSet[(JsonElement, JsonElement?)](), choice)
}

func HasMixedAlternatives(
    references ApiReferences, schema JsonElement, inheritedAnchor JsonElement?,
    active HashSet[(JsonElement, JsonElement?)], choice NullableChoice?
) bool {
    let anchor = references.UpdateDynamicAnchor(schema, inheritedAnchor)
    if schema.ValueKind != JsonValueKind.Object || !active.Add((schema, anchor)) {
        return false
    }
    try {
        if MixedTypeArray(schema) {
            return true
        }
        let reference = ReferenceKeyword(schema)
        if reference != "" && HasMixedAlternatives(references, Target(references, schema, reference, anchor), anchor, active, choice) {
            return true
        }
        for keyword in []string{"allOf", "oneOf", "anyOf"} {
            if let selected = choice {
                if selected.Site.Equals(schema) && selected.Keyword == keyword {
                    if HasMixedAlternatives(references, selected.Branch, anchor, active, choice) {
                        return true
                    }
                    continue
                }
            }
            let alternatives = Field(schema, keyword)
            if alternatives.ValueKind == JsonValueKind.Array {
                for branch in alternatives.EnumerateArray() {
                    if ExplicitObject(references, branch, anchor, choice) {
                        continue
                    }
                    if HasMixedAlternatives(references, branch, anchor, active, choice) {
                        return true
                    }
                    if keyword != "allOf" {
                        let resolved = ResolveSchema(references, branch, anchor)
                        if SchemaType(resolved) != "" ||
                           ObjectShape(references, branch, anchor).Fields.Count == 0 {
                            return true
                        }
                    }
                }
            }
        }
    } finally {
        let _ = active.Remove((schema, anchor))
    }
    return false
}

// Properties and discriminator literals on properties alone are not proof of object-only representation.
func ExplicitObject(
    references ApiReferences, schema JsonElement, inheritedAnchor JsonElement?,
    choice NullableChoice?
) bool -> DeclaredTypes.ForWire(references, schema, inheritedAnchor, choice) == DeclaredTypes.Object

func Primitive(kind string) bool {
    return kind == "string" || kind == "bool" || kind == "int64" || kind == "uint64" || kind == "decimal" || kind == "float64"
}

func AllowsNull(references ApiReferences, schema JsonElement, anchor JsonElement?) bool {
    let rule = AnalyzeNull(references, schema, anchor, HashSet[(JsonElement, JsonElement?)]())
    return rule == NullRule.Allowed || rule == NullRule.Only
}

func FindNullableChoice(references ApiReferences, schema JsonElement, anchor JsonElement?) NullableChoice? {
    for keyword in []string{"oneOf", "anyOf"} {
        let branches = Field(schema, keyword)
        if branches.ValueKind == JsonValueKind.Array && branches.GetArrayLength() == 2 {
            for i in 0 ... 2 {
                if AnalyzeNull(references, branches[i], anchor, HashSet[(JsonElement, JsonElement?)]()) == NullRule.Only {
                    return NullableChoice(schema, keyword, branches[1 - i])
                }
            }
        }
    }
    return nil
}

internal enum NullRule {
    Unspecified,
    Excluded,
    Allowed,
    Only
}

// Track explicit null arms of the supported wire shapes, not validation of
// arbitrary schemas (an untyped object declaration is not a nullable marker).
func AnalyzeNull(
    references ApiReferences, schema JsonElement, inheritedAnchor JsonElement?, active HashSet[(JsonElement, JsonElement?)]
) NullRule {
    let anchor = references.UpdateDynamicAnchor(schema, inheritedAnchor)
    if schema.ValueKind == JsonValueKind.False {
        return NullRule.Excluded
    }
    if schema.ValueKind != JsonValueKind.Object || !active.Add((schema, anchor)) {
        return NullRule.Unspecified
    }
    var rule = NullRule.Unspecified
    let type = Field(schema, "type")
    if type.ValueKind == JsonValueKind.String {
        rule = if type.GetString() == "null" { NullRule.Only } else { NullRule.Excluded }
    } else if type.ValueKind == JsonValueKind.Array {
        rule = NullChoices(type, true)
    }
    let literal = Field(schema, "const")
    if literal.ValueKind != JsonValueKind.Undefined {
        rule = IntersectNull(rule, if literal.ValueKind == JsonValueKind.Null { NullRule.Only } else { NullRule.Excluded })
    }
    let values = Field(schema, "enum")
    if values.ValueKind == JsonValueKind.Array {
        rule = IntersectNull(rule, NullChoices(values, false))
    }
    let reference = ReferenceKeyword(schema)
    if reference != "" {
        rule = IntersectNull(rule, AnalyzeNull(references, Target(references, schema, reference, anchor), anchor, active))
    }
    for keyword in []string{"allOf", "oneOf", "anyOf"} {
        let branches = Field(schema, keyword)
        if branches.ValueKind != JsonValueKind.Array {
            continue
        }
        var matches = 0
        var only = true
        var unspecified = false
        for branch in branches.EnumerateArray() {
            let part = AnalyzeNull(references, branch, anchor, active)
            if keyword == "allOf" {
                rule = IntersectNull(rule, part)
            } else {
                if part == NullRule.Only || part == NullRule.Allowed {
                    matches++
                }
                only = only && part == NullRule.Only
                unspecified = unspecified || part == NullRule.Unspecified
            }
        }
        if keyword != "allOf" {
            let choice = if matches == 0 && unspecified { NullRule.Unspecified }
                else if matches == 0 || (keyword == "oneOf" && matches > 1) { NullRule.Excluded }
                else if only { NullRule.Only } else { NullRule.Allowed }
            rule = IntersectNull(rule, choice)
        }
    }
    let _ = active.Remove((schema, anchor))
    return rule
}

func NullChoices(values JsonElement, types bool) NullRule {
    for value in values.EnumerateArray() {
        if (types && value.GetString() == "null") || (!types && value.ValueKind == JsonValueKind.Null) {
            return if values.GetArrayLength() == 1 { NullRule.Only } else { NullRule.Allowed }
        }
    }
    return NullRule.Excluded
}

func IntersectNull(first NullRule, second NullRule) NullRule {
    if first == NullRule.Excluded || second == NullRule.Excluded { return NullRule.Excluded }
    if first == NullRule.Only || second == NullRule.Only { return NullRule.Only }
    if first == NullRule.Allowed || second == NullRule.Allowed { return NullRule.Allowed }
    return NullRule.Unspecified
}

func SchemaType(schema JsonElement) string {
    let types = Field(schema, "type")
    if types.ValueKind == JsonValueKind.Array && types.GetArrayLength() == 1 {
        return types[0].GetString()!!
    }
    if types.ValueKind == JsonValueKind.Array && types.GetArrayLength() == 2 && NullChoices(types, true) == NullRule.Allowed {
        return if types[0].GetString() == "null" { types[1].GetString()!! } else { types[0].GetString()!! }
    }
    return Text(schema, "type")
}

func ExplicitNumericRepresentation(schema JsonElement) string {
    let annotation = Text(schema, "x-type")
    let format = Text(schema, "format")
    if annotation == "decimal" || annotation == "money" || format == "decimal" || format == "money" ||
       Field(schema, "x-money").ValueKind == JsonValueKind.True || Field(schema, "money").ValueKind == JsonValueKind.True {
        return "decimal"
    }
    if format == "uint64" || annotation == "uint64" {
        return "uint64"
    }
    return if format == "int64" || annotation == "int64" { "int64" } else { "" }
}

func ProjectedNumericRepresentation(
    references ApiReferences, site JsonElement, inheritedAnchor JsonElement?,
    branch JsonElement, branchAnchor JsonElement?, target JsonElement, wire string
) string {
    let kind = SchemaType(branch)
    let resolved = SchemaType(target)
    if kind != "number" && kind != "integer" && resolved != "number" && resolved != "integer" {
        return ""
    }
    return NumericRepresentation(references, site, inheritedAnchor, branch, branchAnchor, wire)
}

func NumericRepresentation(
    references ApiReferences, site JsonElement, inheritedAnchor JsonElement?,
    branch JsonElement, branchAnchor JsonElement?, wire string
) string {
    let outer = NumericRepresentationAlongReferences(references, site, inheritedAnchor)
    if outer != "" {
        return outer
    }
    if !site.Equals(branch) {
        let projected = NumericRepresentationAlongReferences(references, branch, branchAnchor)
        if projected != "" {
            return projected
        }
    }
    if wire is "costUsd" or "maxSessionCostUsd" {
        let types = DeclaredTypes.ForWire(references, site, inheritedAnchor) & ~DeclaredTypes.Null
        if types != 0 && (types & ~DeclaredTypes.Number) == 0 {
            return "decimal"
        }
    }
    return ""
}

func NumericRepresentationAlongReferences(references ApiReferences, site JsonElement, inheritedAnchor JsonElement?) string {
    var schema = site
    var anchor = references.UpdateDynamicAnchor(schema, inheritedAnchor)
    let seen = HashSet[(JsonElement, JsonElement?)]()
    while seen.Add((schema, anchor)) {
        let representation = ExplicitNumericRepresentation(schema)
        if representation != "" {
            return representation
        }
        let keyword = ReferenceKeyword(schema)
        if keyword == "" {
            break
        }
        schema = Target(references, schema, keyword, anchor)
        anchor = references.UpdateDynamicAnchor(schema, anchor)
    }
    return ""
}

func ValueType(schema JsonElement) string {
    let representation = ExplicitNumericRepresentation(schema)
    if representation != "" {
        return representation
    }
    if Field(schema, "x-extensible-enum").ValueKind == JsonValueKind.Array {
        return "string"
    }
    return switch SchemaType(schema) {
        case "integer": "int64"
        case "number": "float64"
        case "string": "string"
        case "boolean": "bool"
        default: "JsonElement"
    }
}

func ComposedValueType(site JsonElement, target JsonElement, types int32) string {
    if types == 0 {
        return "JsonElement"
    }
    let authored = ValueType(site)
    if authored != "JsonElement" {
        return authored
    }
    let resolved = ValueType(target)
    if resolved != "JsonElement" {
        return resolved
    }
    return switch types & ~DeclaredTypes.Null {
        case DeclaredTypes.String: "string"
        case DeclaredTypes.Boolean: "bool"
        case DeclaredTypes.Integer: "int64"
        case DeclaredTypes.Number: "float64"
        default: "JsonElement"
    }
}
