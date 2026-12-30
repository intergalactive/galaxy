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
    internal let IsValueType bool

    internal init(
        wire string,
        member string,
        baseKind string,
        typeName string,
        required bool,
        extensibleEnumType string?,
        allowsNull bool,
        isValueType bool
    ) {
        Wire = wire
        Member = member
        BaseKind = baseKind
        TypeName = typeName
        Required = required
        ExtensibleEnumType = extensibleEnumType
        AllowsNull = allowsNull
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
    private let memberKinds Dictionary[string, List[string]] = Dictionary[string, List[string]](StringComparer.Ordinal)
    private let expandingCollections HashSet[(JsonElement, JsonElement?)] = HashSet[(JsonElement, JsonElement?)]()
    private let activeNames Dictionary[(JsonElement, JsonElement?), string] = Dictionary[(JsonElement, JsonElement?), string]()
    private let inlineNames Dictionary[(JsonElement, JsonElement?), string] = Dictionary[(JsonElement, JsonElement?), string]()
    private let dtoShapes Dictionary[string, ObjectShape] = Dictionary[string, ObjectShape](StringComparer.Ordinal)
    private let bindSerialized HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let rawSessionIds HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private var trackForeignAssignments bool = false
    private var emittingSharedDefinition bool = false
    private let source Source = Source()
    internal let AssignmentObjects Dictionary[string, EmittedObjectInfo] = Dictionary[string, EmittedObjectInfo](StringComparer.Ordinal)
    internal let AssignmentUnions HashSet[string] = HashSet[string](StringComparer.Ordinal)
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

    internal func Finish(peer WireEmitter? = nil) string {
        let metadata = SortedSet[string](registered, StringComparer.Ordinal)
        for name in referencedTypes {
            if !registered.Contains(name) && peer?.registered.Contains(name) != true {
                throw InvalidDataException("'$context' references generated type '$name', but no declaration was emitted.")
            }
            let _ = metadata.Add(name)
        }
        let collections = SortedSet[string](StringComparer.Ordinal)
        let converters = SortedSet[string](StringComparer.Ordinal)
        if context == "RpcJsonContext" || context == "SessionEventsJsonContext" {
            let _ = converters.Add("ContractInt64Converter")
        }
        if context == "SessionEventsJsonContext" {
            let _ = converters.Add("ContractUInt64Converter")
        }
        let seen = HashSet[string](StringComparer.Ordinal)
        for name in List[string](metadata) {
            CollectMetadata(name, peer, metadata, collections, converters, seen)
        }
        // gsgen 0.6.85 cannot parse a constructed generic in JsonSerializable.
        // Root collections used only inside converters through ordinary props.
        if collections.Count > 0 {
            Register("${context}Collections")
            let _ = metadata.Add("${context}Collections")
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
        if context is "RpcJsonContext" or "SessionEventsJsonContext" {
            // Match Limits.MaxJsonNestingDepth without a product reference.
            source.Line("    MaxDepth = 1000,")
        }
        let converterTypes = List[string]{"typeof(ContractRawJsonConverter)"}
        for converter in converters {
            converterTypes.Add("typeof($converter)")
        }
        source.Line("    GenerationMode = JsonSourceGenerationMode.Metadata, Converters = []Type{${string.Join(", ", converterTypes)}})")
        source.Line("@JsonSerializable(typeof(JsonElement))")
        for name in metadata {
            source.Line("@JsonSerializable(typeof($name))")
        }
        source.Line("public partial class $context : JsonSerializerContext { }")
        return source.Finish()
    }

    private func CollectMetadata(kind string, peer WireEmitter?, metadata SortedSet[string],
                                 collections SortedSet[string], converters SortedSet[string], seen HashSet[string]) {
        let name = kind.TrimEnd('?')
        if !seen.Add(name) { return }
        if name == "uint64" {
            let _ = converters.Add("ContractUInt64Converter")
            return
        }
        for prefix in []string{"List[", "Dictionary[string, "} {
            if name.StartsWith(prefix, StringComparison.Ordinal) {
                CollectMetadata(name.Substring(prefix.Length, name.Length - prefix.Length - 1), peer, metadata, collections, converters, seen)
                return
            }
        }
        let emitter = if registered.Contains(name) { this } else { peer }
        if emitter == nil || !emitter.registered.Contains(name) { return }
        let _ = metadata.Add(name)
        if emitter.memberKinds.TryGetValue(name, out let members) {
            for member in members {
                CollectMetadata(member, peer, metadata, collections, converters, seen)
            }
        }
        let optional = emitter.OptionalReferenceKinds.GetValueOrDefault(name)
        if let value = optional ?? emitter.EmittedScalars.GetValueOrDefault(name) {
            // These converters query the caller's options, not the defining context.
            if value.Contains('[') || (optional != nil && Primitive(value)) {
                let _ = collections.Add(value)
            }
            if optional != nil || !Primitive(value) {
                CollectMetadata(value, peer, metadata, collections, converters, seen)
            }
        }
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

    internal func ImportAssignmentTypes(peer WireEmitter) {
        for name in peer.AssignmentObjects.Keys {
            let _ = UseGeneratedType(name)
        }
    }

    internal func Definitions(root JsonElement, eventVariants HashSet[JsonElement]? = nil) {
        for key in []string{"definitions", "$$defs"} {
            let definitions = Field(root, key)
            if definitions.ValueKind == JsonValueKind.Object {
                for item in definitions.EnumerateObject() {
                    let shared = references.IsSharedDefinition(item.Value)
                    if context == "SessionEventsJsonContext" &&
                       ((item.Name is "SessionEvent" or "SessionEventEnvelope") ||
                        (!shared &&
                         (item.Name == "SessionEventWriterEnvelope" || EventMarkers(references, item.Value).Internal ||
                          eventVariants?.Contains(item.Value) == true))) {
                        continue
                    }
                    trackForeignAssignments = context == "RpcJsonContext" && references.IsEventDependency(item.Value)
                    emittingSharedDefinition = shared
                    try {
                        Emit(root, Identifier(item.Name), item.Value)
                    } finally {
                        trackForeignAssignments = false
                        emittingSharedDefinition = false
                    }
                }
            }
        }
    }

    internal func BindsSerializedSession(name string) bool -> bindSerialized.Contains(name)
    internal func HasRawSessionId(name string) bool -> rawSessionIds.Contains(name)
    internal func DtoShape(name string) ObjectShape -> dtoShapes[name]

    internal func Emit(root JsonElement, name string, node JsonElement, allowDefinitionReuse bool = false, anchor JsonElement? = nil) {
        if allowDefinitionReuse && registered.Contains(name) && ReferenceName(node) == name {
            return
        }
        Register(name)
        if let sharedType = CrossDocumentType(node, anchor) {
            Scalar(name, default(JsonElement), sharedType)
            return
        }
        let (branch, branchAnchor) = ValueBranch(references, node, anchor)
        let (schema, schemaAnchor) = FollowSchema(references, branch, branchAnchor)
        if IsRawJson(schema) {
            Scalar(name, default(JsonElement), "JsonElement")
            return
        }
        if context == "SessionEventsJsonContext" && Field(schema, "oneOf").ValueKind == JsonValueKind.Array {
            for envelope in []string{"SessionEvent", "SessionEventEnvelope"} {
                let (definition, _, _) = SpecialEventDefinition(root, envelope)
                if definition.Equals(schema) {
                    Scalar(name, default(JsonElement), envelope)
                    return
                }
            }
        }
        let literal = WireLiteral(branch, branchAnchor)
        if literal.State == StringLiteralState.Literal {
            Scalar(name, node, "string")
            return
        }
        let key = TypeKey(references, branch, branchAnchor)
        if !activeNames.TryAdd(key, name) {
            throw InvalidDataException("Unable to allocate recursive generated type '$name'.")
        }
        try {
            let types = DeclaredTypes.ForWire(references, branch, branchAnchor)
            let objectShape = (types & DeclaredTypes.Object) != 0
            let array = (types & ~DeclaredTypes.Null) == DeclaredTypes.Array
            if objectShape && !HostEventProfile.IsScope(references.PathOf(schema)) &&
               KindUnion(root, name, branch, branchAnchor) {
                let _ = bindSerialized.Add(name)
                return
            }
            let shape = ObjectShape(references, branch, branchAnchor,
                unconditionalOnly: IsOpenObjectAlternatives(schema), opaqueRaw: true)
            if array || (objectShape && shape.Fields.Count == 0 && shape.Additional.ValueKind == JsonValueKind.Object) {
                let collection = CollectionType(root, name, schema, schemaAnchor, shape, array)
                Scalar(name, schema, collection)
            } else if types == DeclaredTypes.Object {
                ObjectDto(root, name, shape, preserveExtras: shape.Fields.Count == 0 && shape.Additional.ValueKind != JsonValueKind.False)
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

    private func ObjectDto(root JsonElement, name string, shape ObjectShape, preserveExtras bool = false, eventEnvelope bool = false) {
        dtoShapes.Add(name, shape)
        if !shape.Fields.ContainsKey("sessionId") {
            let _ = bindSerialized.Add(name)
        }
        let objectInfo = EmittedObjectInfo(name)
        let members = List[string]()
        let initializers = List[string]()
        let symbols = GeneratedTypeNames(name)
        let trackAssignments = (context == "SessionEventsJsonContext" || trackForeignAssignments) && !eventEnvelope
        if trackAssignments {
            AssignmentObjects.Add(name, objectInfo)
        }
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
        if preserveExtras || shape.HasExtensionData { let _ = symbols.Member(shape.ExtensionDataMember()) }
        var order = 0
        let dependencies = List[string]()
        memberKinds.Add(name, dependencies)
        for wire, field in shape.Fields {
            let member = symbols.Member(Identifier(wire))
            let required = shape.Required.Contains(wire)
            let anchor = shape.Anchors.GetValueOrDefault(wire)
            let literal = WireLiteral(field, anchor)
            var kind = MemberType(root, name + member, wire, field, anchor)
            let allowsNull = MemberAllowsNull(kind, literal, field, anchor)
            let (nonNull, branchAnchor) = ValueBranch(references, field, anchor)
            let enumType = if kind != "JsonElement" &&
                              Field(ResolveSchema(references, nonNull, branchAnchor), "x-extensible-enum").ValueKind == JsonValueKind.Array {
                kind
            } else { nil }
            // Nullable optional values need three states, not Nullable<T>'s two.
            let optionalNull = !required && allowsNull
            if optionalNull {
                if kind == "decimal" {
                    kind = "OptionalMoney"
                } else {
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
            dependencies.Add(kind)
            let isValueType = raw || optionalNull || (Primitive(kind) && kind != "string")
            objectInfo.Properties.Add(EmittedPropertyInfo(wire, member, kind, typeName, required, enumType, allowsNull, isValueType))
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
        if preserveExtras || shape.HasExtensionData {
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
    }

    private func WireLiteral(field JsonElement, anchor JsonElement?) StringLiteralResolution {
        let schema = ResolveSchema(references, field, anchor)
        return ProjectedStringLiteral(schema)
    }

    private func MemberAllowsNull(kind string, literal StringLiteralResolution, field JsonElement, anchor JsonElement?) bool ->
        kind != "JsonElement" && literal.State != StringLiteralState.Literal && AllowsNull(references, field, anchor)

    private func ResolveMember(wire string, field JsonElement, anchor JsonElement?) MemberWireShape {
        let (branch, branchAnchor) = ValueBranch(references, field, anchor)
        let (schema, schemaAnchor) = FollowSchema(references, branch, branchAnchor)
        let representation = if IsRawJson(schema) { "JsonElement" }
            else if WireLiteral(branch, branchAnchor).State == StringLiteralState.Literal { "string" }
            else { NumericRepresentation(references, field, anchor, branch, branchAnchor, wire) }
        if representation != "" {
            return MemberWireShape(branch, branchAnchor, schema, schemaAnchor, representation, true, false, false, false, nil)
        }
        let types = DeclaredTypes.ForWire(references, branch, branchAnchor)
        let objectShape = types == DeclaredTypes.Object
        let array = (types & ~DeclaredTypes.Null) == DeclaredTypes.Array
        let shape = ObjectShape(references, branch, branchAnchor, opaqueRaw: true)
        let isMap = objectShape && shape.Fields.Count == 0 && shape.Additional.ValueKind == JsonValueKind.Object
        let enumeration = Field(schema, "x-extensible-enum").ValueKind == JsonValueKind.Array ||
                          (context != "SessionEventsJsonContext" && Field(schema, "enum").ValueKind == JsonValueKind.Array)
        let kind = if objectShape || array { "" } else { ComposedValueType(branch, schema, types) }
        return MemberWireShape(branch, branchAnchor, schema, schemaAnchor, kind, false, array, isMap, enumeration, shape)
    }

    private func MemberType(root JsonElement, suggested string, wire string, field JsonElement, anchor JsonElement?) string {
        let model = ResolveMember(wire, field, anchor)
        if !IsRawJson(model.Schema) {
            if let sharedType = CrossDocumentType(field, anchor) {
                return sharedType
            }
        }
        let branch = model.Branch
        let branchAnchor = model.BranchAnchor
        let branchReference = ReferenceName(branch, branchAnchor)
        if model.Kind != "JsonElement" && branchReference != "" && IsCrossDocumentRef(branch) {
            return UseGeneratedType(branchReference)
        }
        if model.OverrideType {
            return model.Kind
        }
        let reference = if branchReference != "" { branchReference } else { ReferenceName(field, anchor) }
        let key = TypeKey(references, branch, branchAnchor)
        if activeNames.TryGetValue(key, out let active) {
            return UseGeneratedType(active)
        }
        if inlineNames.TryGetValue(key, out let existing) {
            return UseGeneratedType(existing)
        }
        if model.Array || model.Map {
            // A recursive map/list needs its named wrapper at the recursive
            // edge, not an infinitely expanded generic type.
            if !expandingCollections.Add(key) {
                if reference != "" {
                    return UseGeneratedType(reference)
                }
                Emit(root, suggested, branch, false, branchAnchor)
                inlineNames.Add(key, suggested)
                return suggested
            }
            let collection = CollectionType(root, suggested, model.Schema, model.SchemaAnchor, model.Shape!!, model.Array)
            let _ = expandingCollections.Remove(key)
            return collection
        }
        if model.Kind == "" || model.Enumeration {
            if reference != "" {
                return UseGeneratedType(reference)
            }
            Emit(root, suggested, branch, false, branchAnchor)
            inlineNames.Add(key, suggested)
            return suggested
        }
        return model.Kind
    }

    internal func SameMemberRepresentation(root JsonElement, wire string, first JsonElement, firstAnchor JsonElement?,
                                           second JsonElement, secondAnchor JsonElement?) bool {
        return MatchMember(root, wire, (first, firstAnchor), (second, secondAnchor),
            HashSet[(string, (JsonElement, JsonElement?), (JsonElement, JsonElement?))]())
    }

    private func MatchMember(root JsonElement, wire string, first (JsonElement, JsonElement?), second (JsonElement, JsonElement?),
                             seen HashSet[(string, (JsonElement, JsonElement?), (JsonElement, JsonElement?))]) bool {
        if first.Equals(second) || !seen.Add((wire, first, second)) { return true }
        let (leftNode, leftAnchor) = first
        let (rightNode, rightAnchor) = second
        let left = ResolveMember(wire, leftNode, leftAnchor)
        let right = ResolveMember(wire, rightNode, rightAnchor)
        if left.Kind != right.Kind || left.Array != right.Array || left.Map != right.Map ||
           left.Enumeration != right.Enumeration ||
           MemberAllowsNull(left.Kind, WireLiteral(leftNode, leftAnchor), leftNode, leftAnchor) !=
           MemberAllowsNull(right.Kind, WireLiteral(rightNode, rightAnchor), rightNode, rightAnchor) {
            return false
        }
        if left.Array {
            return MatchMember(root, "", (Field(left.Schema, "items"), left.SchemaAnchor),
                (Field(right.Schema, "items"), right.SchemaAnchor), seen)
        }
        if left.Map {
            let a = left.Shape!!
            let b = right.Shape!!
            return MatchMember(root, "", (a.Additional, a.AdditionalAnchor), (b.Additional, b.AdditionalAnchor), seen)
        }
        if left.Kind != "" { return true }
        for name in []string{"SessionEvent", "SessionEventEnvelope"} {
            let (special, _, _) = SpecialEventDefinition(root, name)
            if special.Equals(left.Schema) || special.Equals(right.Schema) {
                return left.Schema.Equals(right.Schema)
            }
        }
        let leftUnion = FindKindUnion(left.Branch, left.BranchAnchor)
        let rightUnion = FindKindUnion(right.Branch, right.BranchAnchor)
        if leftUnion != nil || rightUnion != nil {
            if leftUnion == nil || rightUnion == nil || leftUnion.Cases.Count != rightUnion.Cases.Count { return false }
            for tag, branch in leftUnion.Cases {
                if !rightUnion.Cases.TryGetValue(tag, out let other) ||
                   !MatchMember(root, "", (branch, leftUnion.Anchor), (other, rightUnion.Anchor), seen) { return false }
            }
            return true
        }
        let a = left.Shape!!
        let b = right.Shape!!
        let aExtras = a.HasExtensionData || (a.Fields.Count == 0 && a.Additional.ValueKind != JsonValueKind.False)
        let bExtras = b.HasExtensionData || (b.Fields.Count == 0 && b.Additional.ValueKind != JsonValueKind.False)
        if aExtras != bExtras || a.Fields.Count != b.Fields.Count { return false }
        for name, field in a.Fields {
            if !b.Fields.TryGetValue(name, out let other) || a.Required.Contains(name) != b.Required.Contains(name) ||
               !MatchMember(root, name, (field, a.Anchors.GetValueOrDefault(name)), (other, b.Anchors.GetValueOrDefault(name)), seen) {
                return false
            }
        }
        return true
    }

    private func CollectionType(root JsonElement, suggested string, schema JsonElement, anchor JsonElement?,
                                shape ObjectShape, array bool) string {
        let child = if array { Field(schema, "items") } else { shape.Additional }
        let childAnchor = if array { anchor } else { shape.AdditionalAnchor }
        var item = MemberType(root, suggested + "Item", "", child, childAnchor)
        if item != "JsonElement" && AllowsNull(references, child, childAnchor) {
            // gsgen erases reference nullability within generic metadata.
            item = if Primitive(item) && item != "string" { "$item?" } else { OptionalReference(suggested + "NullableItem", item) }
        }
        return if array { "List[$item]" } else { "Dictionary[string, $item]" }
    }

    // A nullable reference alone cannot distinguish a missing property from an
    // explicit null. A closed converter keeps gsgen metadata fully static.
    private func OptionalReference(name string, kind string) string {
        Register(name)
        Reserve(name + "Converter")
        OptionalReferenceKinds.Add(name, kind)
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
    func ReferenceName(schema JsonElement, anchor JsonElement? = nil) string {
        if IsRawJson(schema) {
            return ""
        }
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
        if let name = references.DefinitionName(target) {
            return Identifier(name)
        }
        return ""
    }

    internal func CrossDocumentType(node JsonElement, anchor JsonElement? = nil) string? {
        var site = node
        var active = anchor
        let seen = HashSet[(JsonElement, JsonElement?)]()
        while !IsRawJson(site) && seen.Add((site, active)) {
            active = references.UpdateDynamicAnchor(site, active)
            // Stop at the first authored foreign reference, even if its target is another alias.
            let branch = if IsCrossDocumentRef(site) { site } else { NullableReferenceArm(Field(site, "anyOf")) ?? site }
            let name = ReferenceName(branch, active)
            if name == "" { return nil }
            if IsCrossDocumentRef(branch) {
                return UseGeneratedType(name)
            }
            active = references.UpdateDynamicAnchor(branch, active)
            site = Target(references, branch, ReferenceKeyword(branch), active)
        }
        return nil
    }

    // A scalar definition is a named DTO, not a one-property wire object.
    private func Scalar(name string, schema JsonElement, kind string) {
        let _ = GeneratedTypeNames(name).Member("Value")
        let _ = bindSerialized.Add(name)
        EmittedScalars.Add(name, kind)
        Reserve(name + "Converter")
        source.Line("@JsonConverter(typeof(${name}Converter))")
        source.Line("public partial class $name {")
        let openValues = Field(schema, "x-extensible-enum")
        let values = if openValues.ValueKind == JsonValueKind.Array { openValues } else { Field(schema, "enum") }
        let minimumConstants = if openValues.ValueKind == JsonValueKind.Array { 1 } else { 2 }
        if values.ValueKind == JsonValueKind.Array && values.GetArrayLength() >= minimumConstants {
            let constants = HashSet[string]([]string{"Value", name}, StringComparer.Ordinal)
            let suffixes = Dictionary[string, int32](StringComparer.Ordinal)
            for value in values.EnumerateArray() {
                let wire = value.GetString()!!
                let member = Identifier(wire, "KnownValue")
                let stem = if member == "Value" || member == name { "Known$member" } else { member }
                var constant = stem
                var suffix = suffixes.GetValueOrDefault(stem, 2)
                while !constants.Add(constant) {
                    constant = stem + suffix.ToString(CultureInfo.InvariantCulture)
                    suffix++
                }
                suffixes[stem] = suffix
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
        let exactIntegers = context == "SessionEventsJsonContext" || trackForeignAssignments || emittingSharedDefinition
        let read = switch kind {
            case "string": "reader.GetString() ?? throw JsonException()"
            case "bool": "reader.GetBoolean()"
            case "decimal": "reader.GetDecimal()"
            case "int64": if exactIntegers { "ContractValidation.ReadInt64(ref reader)" } else { "reader.GetInt64()" }
            case "uint64": if exactIntegers { "ContractValidation.ReadUInt64(ref reader)" } else { "reader.GetUInt64()" }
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

func IsCrossDocumentRef(schema JsonElement) bool {
    let text = Text(schema, "$$ref")
    return text.Length != 0 && !text.StartsWith('#')
}

internal data class MemberWireShape(
    Branch JsonElement, BranchAnchor JsonElement?, Schema JsonElement, SchemaAnchor JsonElement?, Kind string,
    OverrideType bool, Array bool, Map bool, Enumeration bool, Shape ObjectShape?
)

func HasShapeSiblings(schema JsonElement, except string = "") bool {
    if HasPatternProperties(schema) {
        return true
    }
    for key in []string{"type", "properties", "required", "additionalProperties", "allOf", "oneOf", "anyOf",
                       "dependentSchemas", "dependencies",
                       "items", "const", "enum", "x-type", "x-extensible-enum", "x-money", "money"} {
        if key != except && Field(schema, key).ValueKind != JsonValueKind.Undefined {
            return true
        }
    }
    return false
}

internal data class NullableChoice(Site JsonElement, Keyword string, Branch JsonElement)

func ValueBranch(references ApiReferences, node JsonElement, inheritedAnchor JsonElement?) (JsonElement, JsonElement?) {
    var schema = node
    var anchor = inheritedAnchor
    var branch = node
    var branchAnchor = inheritedAnchor
    let seen = HashSet[(JsonElement, JsonElement?)]()
    while true {
        let (resolved, resolvedAnchor) = FollowSchema(references, schema, anchor)
        if IsRawJson(resolved) || !seen.Add((resolved, resolvedAnchor)) {
            return (branch, branchAnchor)
        }
        let arm = NullableReferenceArm(Field(resolved, "anyOf"))
        if arm == nil { return (branch, branchAnchor) }
        branch = arm
        branchAnchor = resolvedAnchor
        schema = branch
        anchor = branchAnchor
    }
}

func TypeKey(references ApiReferences, site JsonElement, inheritedAnchor JsonElement?) (JsonElement, JsonElement?) {
    var schema = site
    var anchor = references.UpdateDynamicAnchor(schema, inheritedAnchor)
    // Follow bare aliases, not the reference inside the effective shape.
    // FollowSchema has already checked for alias cycles at the caller.
    while !IsRawJson(schema) && !HasShapeSiblings(schema) {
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
    while !IsRawJson(schema) {
        let keyword = ReferenceKeyword(schema)
        if keyword == "" {
            break
        }
        if !seen.Add((schema, anchor)) {
            throw InvalidDataException("Cyclic schema alias '${Text(schema, keyword)}'.")
        }
        schema = Target(references, schema, keyword, anchor)
        anchor = references.UpdateDynamicAnchor(schema, anchor)
    }
    return (schema, anchor)
}

func ResolveSchema(references ApiReferences, node JsonElement, anchor JsonElement? = nil) JsonElement {
    return FollowSchema(references, node, anchor).Item1
}

func Primitive(kind string) bool {
    return kind == "string" || kind == "bool" || kind == "int64" || kind == "uint64" || kind == "decimal" || kind == "float64"
}

func AllowsNull(references ApiReferences, schema JsonElement, anchor JsonElement?) bool {
    let rule = AnalyzeNull(references, schema, anchor, HashSet[(JsonElement, JsonElement?)]())
    return rule == NullRule.Allowed || rule == NullRule.Only
}

internal enum NullRule {
    Unspecified,
    Excluded,
    Allowed,
    Only
}

// Track explicit null arms of the supported wire shapes, not validation of
// arbitrary schemas (an untyped object declaration is not a nullable marker).
// Opaque (x-raw-json) schemas are Unspecified unless throughRaw asks for the
// assertions they still apply to the JSON value.
func AnalyzeNull(
    references ApiReferences, schema JsonElement, inheritedAnchor JsonElement?, active HashSet[(JsonElement, JsonElement?)],
    throughRaw bool = false
) NullRule {
    if !throughRaw && IsRawJson(schema) {
        return NullRule.Unspecified
    }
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
        if let target = AssertionTarget(references, schema, reference, anchor) {
            rule = IntersectNull(rule, AnalyzeNull(references, target, anchor, active, throughRaw))
        }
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
            let part = AnalyzeNull(references, branch, anchor, active, throughRaw)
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
    if annotation == "decimal" || annotation == "money" ||
       Field(schema, "x-money").ValueKind == JsonValueKind.True || Field(schema, "money").ValueKind == JsonValueKind.True {
        return "decimal"
    }
    if annotation == "uint64" {
        return "uint64"
    }
    return if annotation == "int64" { "int64" } else { "" }
}

func ProjectsMoneyMember(wire string) bool -> wire is "costUsd" or "maxSessionCostUsd"

func ProjectedStringLiteral(schema JsonElement) StringLiteralResolution {
    if !IsRawJson(schema) {
        let constant = Field(schema, "const")
        let values = Field(schema, "enum")
        if constant.ValueKind == JsonValueKind.String {
            return StringLiteralResolution(StringLiteralState.Literal, constant.GetString())
        }
        if values.ValueKind == JsonValueKind.Array && values.GetArrayLength() == 1 {
            return StringLiteralResolution(StringLiteralState.Literal, values[0].GetString())
        }
    }
    return StringLiteralResolution(StringLiteralState.Absent, nil)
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
    if ProjectsMoneyMember(wire) {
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
    while !IsRawJson(schema) && seen.Add((schema, anchor)) {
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
    if Field(schema, "enum").ValueKind == JsonValueKind.Array {
        return "string"
    }
    return switch SchemaType(schema) {
        case "integer": "int64"
        case "number": "float64"
        case "string": "string"
        case "boolean": "bool"
        default: ""
    }
}

func ComposedValueType(site JsonElement, target JsonElement, types int32) string {
    let authored = ValueType(site)
    if authored != "" {
        return authored
    }
    let resolved = ValueType(target)
    if resolved != "" {
        return resolved
    }
    return switch types & ~DeclaredTypes.Null {
        case DeclaredTypes.String: "string"
        case DeclaredTypes.Boolean: "bool"
        case DeclaredTypes.Integer: "int64"
        case DeclaredTypes.Number: "float64"
        default: throw InvalidDataException("A value outside the schema authoring profile reached code generation.")
    }
}
