package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Linq
import System.Text
import System.Text.Json

public shared class ContractGenerator {
    public func Generate(schemaDir string, outDir string) []string {
        let (files, errors) = GenerateFiles(schemaDir)
        if errors.Length != 0 || files == nil {
            return errors
        }
        let _ = Directory.CreateDirectory(outDir)
        for name, bytes in files {
            let path = Path.Combine(outDir, name)
            if !File.Exists(path) || !File.ReadAllBytes(path).SequenceEqual(bytes) {
                File.WriteAllBytes(path, bytes)
            }
        }
        return Array.Empty[string]()
    }

    public func GenerateFiles(schemaDir string) (SortedDictionary[string, []uint8]?, []string) {
        let inputs = SchemaLint.LoadForGeneration(schemaDir)
        if inputs.Errors.Count != 0 {
            return (nil, inputs.Errors.ToArray())
        }
        try {
            let api = inputs.Documents["api.schema.json"]
            let events = inputs.Documents["session-events.schema.json"]
            let references = inputs.References
            let methods = RpcMethods(api, references)
            let types = HashSet[string]([]string{
                "ContractAccess", "ContractInfo", "ContractMetadata", "ContractOptionalMoneyConverter",
                "ContractRawJsonConverter", "ContractReferenceComparer", "ContractRoute", "ContractSchemaBundle", "ContractWire", "ContractValidation",
                "ContractInt64Converter", "ContractUInt64Converter", "EventDataTransform", "IContractRpcTransport", "IRawContractRpcTransport",
                "NativeContractRoute", "NativeParamBranchMatch", "NativeParamRule", "NativeRouterTable",
                "OptionalMoney", "SessionEventBuilder", "SessionEventPayloadStatus", "SessionEventPersistence",
                "SessionEventRecordValidator", "SessionEventValidationResult",
                // Unqualified framework types referenced by ContractSupport.gs and emitted sources.
                "Action", "ArgumentException", "ArgumentNullException", "Array", "CancellationToken", "CultureInfo",
                "DateOnly", "DateTime", "DateTimeStyles", "Dictionary", "Encoding", "Experimental",
                "ExperimentalAttribute", "Func", "Guid", "HashSet", "InvalidOperationException", "IReadOnlyList",
                "JsonArray", "JsonConverter", "JsonConverterAttribute", "JsonDocument", "JsonElement",
                "JsonEncodedText", "JsonException", "JsonExtensionData", "JsonExtensionDataAttribute", "JsonIgnore",
                "JsonIgnoreAttribute", "JsonIgnoreCondition", "JsonMarshal", "JsonPropertyName", "JsonPropertyNameAttribute",
                "JsonNode", "JsonObject", "JsonProperty", "JsonPropertyOrder", "JsonPropertyOrderAttribute", "JsonSerializable", "JsonSerializableAttribute",
                "JsonReaderOptions", "JsonSerializer", "JsonSerializerContext", "JsonSerializerOptions", "JsonSourceGenerationMode",
                "JsonSourceGenerationOptions", "JsonSourceGenerationOptionsAttribute", "JsonTokenType",
                "JsonTypeInfo", "JsonValueKind", "List", "Math", "MemoryStream", "Object", "ReadOnlyMemory", "ReferenceEqualityComparer",
                "Regex", "RegexOptions", "RuntimeHelpers", "Stack", "Stream", "StringBuilder", "StringComparer", "StringComparison", "Task",
                "TimeProvider", "Timeout", "TimeSpan", "Type",
                "Utf8", "Utf8JsonReader", "Utf8JsonWriter"
            }, StringComparer.Ordinal)
            let rpc = WireEmitter("RpcJsonContext", types, references)
            let session = WireEmitter("SessionEventsJsonContext", types, references)
            rpc.Definitions(api)
            rpc.Definitions(inputs.Documents["lifecycle-diagnostics.schema.json"])
            for leaf in methods {
                if leaf.HasParams {
                    leaf.SharedParamsType = rpc.CrossDocumentType(Field(leaf.Schema, "params"))
                }
                if leaf.HasParams && leaf.SharedParamsType == nil {
                    rpc.Emit(api, leaf.ParamsName, Field(leaf.Schema, "params"), true)
                }
                if !leaf.Notification {
                    leaf.SharedResultType = rpc.CrossDocumentType(Field(leaf.Schema, "result"))
                    if leaf.SharedResultType == nil {
                        rpc.Emit(api, leaf.ResultName, Field(leaf.Schema, "result"), true)
                    }
                }
            }
            let (completionWriter, _, _) = SpecialEventDefinition(events, "ToolExecutionCompleteWriterResult")
            let validation = EventValidationEmitter(references).Emit(inputs.Events.AllCases, completionWriter)
            session.Events(events, inputs.Events)
            session.ImportAssignmentTypes(rpc)
            let sessionTypes = session.Finish(rpc)
            let builders = EventBuilderEmitter(session, rpc).Emit()
            let sdk = RpcEmitter(methods, types, references, rpc)
            using let stream = typeof(ContractGenerator).Assembly.GetManifestResourceStream("ContractSupport.gs")!!
            using let reader = StreamReader(stream)
            let sources = Dictionary[string, string](StringComparer.Ordinal) {
                ["ContractSupport.g.gs"] = reader.ReadToEnd().ReplaceLineEndings("\n"),
                ["RpcTypes.g.gs"] = rpc.Finish(session),
                ["SessionEvents.g.gs"] = sessionTypes,
                ["SessionEventPersistence.g.gs"] = inputs.Events.PersistenceSource(),
                ["SessionEventValidation.g.gs"] = validation,
                ["SessionEventBuilders.g.gs"] = builders,
                ["ContractTables.g.gs"] = sdk.Tables(),
                ["NativeRouter.g.gs"] = NativeRouterEmitter(references).Emit(methods),
                ["RpcProxies.g.gs"] = sdk.Proxies(),
                ["ClientHandlers.g.gs"] = sdk.Handlers()
            }
            let files = SortedDictionary[string, []uint8](StringComparer.Ordinal)
            for name, source in sources {
                files.Add(name, Encoding.UTF8.GetBytes(source))
            }
            return (files, Array.Empty[string]())
        } catch (e InvalidDataException) {
            return (nil, []string{"SG024: ${e.Message}"})
        }
    }
}

internal class Source {
    private let text StringBuilder = StringBuilder("// <auto-generated/>\npackage Galaxy.Contracts\n\n")

    internal func Line(value string) {
        let _ = text.Append(value).Append('\n')
    }

    internal func Finish() string -> text.ToString()
}

func Quote(value string) string {
    return "\"" + JsonEncodedText.Encode(value).ToString().Replace("$$", "$$$$") + "\""
}

func Identifier(wire string, fallback string = "") string {
    let result = StringBuilder()
    var upper = true
    for c in wire {
        if !char.IsAsciiLetterOrDigit(c) {
            upper = true
            continue
        }
        if result.Length == 0 && char.IsAsciiDigit(c) {
            let _ = result.Append('N')
        }
        let _ = result.Append(if upper { char.ToUpperInvariant(c) } else { c })
        upper = false
    }
    if result.Length == 0 {
        if fallback != "" {
            return fallback
        }
        throw InvalidDataException("No usable G# identifier for '$wire'.")
    }
    return result.ToString()
}

func Field(schema JsonElement, key string) JsonElement {
    if schema.ValueKind == JsonValueKind.Object && schema.TryGetProperty(key, out let value) {
        return value
    }
    return default(JsonElement)
}

func HasApplicableConditional(schema JsonElement) bool ->
    Field(schema, "if").ValueKind != JsonValueKind.Undefined &&
    (Field(schema, "then").ValueKind != JsonValueKind.Undefined || Field(schema, "else").ValueKind != JsonValueKind.Undefined)

func IsNonAssertingSchemaKeyword(schema JsonElement, name string) bool {
    return switch name {
        case "if" or "then" or "else": !HasApplicableConditional(schema)
        case "$$comment" or "title" or "description" or "examples" or "default" or "deprecated" or "readOnly" or "writeOnly" or
             "contentEncoding" or "contentMediaType" or "contentSchema" or "x-secret" or "x-stability" or "x-feature" or
             "x-raw-json": true
        default: false
    }
}

func AllowsAllPropertyValues(schema JsonElement) bool ->
    (schema.ValueKind is JsonValueKind.True or JsonValueKind.Undefined) ||
    (schema.ValueKind == JsonValueKind.Object && schema.EnumerateObject().All(entry -> IsNonAssertingSchemaKeyword(schema, entry.Name)))

func MapConstrainsProperty(schema JsonElement, name string) bool {
    let patterns = Field(schema, "patternProperties")
    // A named property exempts the key from additionalProperties only at this exact schema site.
    return (patterns.ValueKind == JsonValueKind.Object &&
            patterns.EnumerateObject().Any(pattern -> PatternMayMatch(pattern.Name, name) && !AllowsAllPropertyValues(pattern.Value))) ||
           (!AllowsAllPropertyValues(Field(schema, "additionalProperties")) &&
            Field(Field(schema, "properties"), name).ValueKind == JsonValueKind.Undefined)
}

func HasPatternProperties(schema JsonElement) bool {
    let type = Field(schema, "type")
    if (type.ValueKind == JsonValueKind.String && type.GetString() != "object") ||
       (type.ValueKind == JsonValueKind.Array && !type.EnumerateArray().Any(item -> item.ValueKind == JsonValueKind.String &&
                                                                                   item.GetString() == "object")) {
        return false
    }
    let patterns = Field(schema, "patternProperties")
    return patterns.ValueKind == JsonValueKind.Object && patterns.EnumerateObject().Any()
}

func PatternMayMatch(pattern string, wire string) bool {
    if pattern.Length < 3 || pattern[0] != '^' || pattern[pattern.Length - 1] != '$' {
        return true
    }
    let literal = pattern.Substring(1, pattern.Length - 2)
    if literal.Any(c -> !char.IsAsciiLetterOrDigit(c) && c != '_' && c != '-') {
        return true
    }
    if !wire.StartsWith(literal, StringComparison.Ordinal) {
        return false
    }
    if wire.Length == literal.Length {
        return true
    }
    // Conservatively allow end anchors before a line terminator.
    let next = Convert.ToInt32(wire[literal.Length])
    return next == 10 || next == 13 || next == 8232 || next == 8233
}

func Text(schema JsonElement, key string) string {
    let value = Field(schema, key)
    return if value.ValueKind == JsonValueKind.String { value.GetString()!! } else { "" }
}

func Target(references ApiReferences, site JsonElement, keyword string, anchor JsonElement?) JsonElement {
    return TryTarget(references, site, keyword, anchor) ??
        throw InvalidDataException("Unresolved schema reference '${Field(site, keyword).GetString()}'.")
}

// Protocol lint inspects assertions even inside opaque wire values.
func AssertionTarget(references ApiReferences, site JsonElement, keyword string, anchor JsonElement?) JsonElement? {
    return Target(references, site, keyword, anchor)
}

func TryTarget(references ApiReferences, site JsonElement, keyword string, anchor JsonElement?) JsonElement? {
    let reference = Field(site, keyword)
    return if keyword == "$$recursiveRef" {
        references.ResolveRecursive(site, reference, anchor)
    } else {
        references.Resolve(site, reference)
    }
}

// Merge only the constraints on this object. Do not descend into properties:
// referenced DTOs can contain recursive members.
internal class ObjectShape {
    internal let Fields Dictionary[string, JsonElement] = Dictionary[string, JsonElement](StringComparer.Ordinal)
    internal let Declarations Dictionary[string, List[(JsonElement, JsonElement, JsonElement?)]] =
        Dictionary[string, List[(JsonElement, JsonElement, JsonElement?)]](StringComparer.Ordinal)
    internal let Required HashSet[string] = HashSet[string](StringComparer.Ordinal)
    internal let Anchors Dictionary[string, JsonElement?] = Dictionary[string, JsonElement?](StringComparer.Ordinal)
    internal let ConflictingFields HashSet[string] = HashSet[string](StringComparer.Ordinal)
    internal let ConflictingAlternatives HashSet[string] = HashSet[string](StringComparer.Ordinal)
    internal var Additional JsonElement = default(JsonElement)
    internal var AdditionalAnchor JsonElement? = nil
    internal prop HasExtensionData bool -> Fields.Count > 0 &&
        (RequiresRawAdditional() || Additional.ValueKind == JsonValueKind.True || Additional.ValueKind == JsonValueKind.Object)
    private var conflictingAdditional bool = false
    private var conditionalAdditional bool = false
    internal var HasPatternValues bool = false
    private let references ApiReferences
    private let active HashSet[(JsonElement, JsonElement?)] = HashSet[(JsonElement, JsonElement?)]()
    private let alternativeFields HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let conditionalFields HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let conditionalMaps HashSet[JsonElement] = HashSet[JsonElement]()
    private let selectedUnion JsonElement?
    private let nullableChoice NullableChoice?
    private let unconditionalOnly bool
    private let opaqueRaw bool
    private let protocolAssertions bool
    private let legacyCallbacks List[(JsonElement, JsonElement?)]?

    internal init(
        references ApiReferences, schema JsonElement, anchor JsonElement? = nil,
        selectedUnion JsonElement? = nil, nullableChoice NullableChoice? = nil, unconditionalOnly bool = false,
        legacyCallbacks List[(JsonElement, JsonElement?)]? = nil, opaqueRaw bool = false, protocolAssertions bool = false
    ) {
        this.references = references
        this.selectedUnion = selectedUnion
        this.nullableChoice = nullableChoice
        this.unconditionalOnly = unconditionalOnly
        this.opaqueRaw = opaqueRaw
        this.protocolAssertions = protocolAssertions
        this.legacyCallbacks = legacyCallbacks
        Include(schema, anchor)
    }

    internal func RequiresRawAdditional(kind string = "") bool ->
        conflictingAdditional || conditionalAdditional || (HasPatternValues && (kind == "" || kind == "object"))

    internal func RequiresRawField(name string) bool ->
        ConflictingFields.Contains(name) || conditionalFields.Contains(name) ||
        conditionalMaps.Any(schema -> MapConstrainsProperty(schema, name))

    internal func ExtensionDataMember() string {
        let authored = HashSet[string](Fields.Keys.Select(wire -> Identifier(wire)), StringComparer.Ordinal)
        let prefix = "AdditionalProperties"
        var member = prefix
        var suffix = 1
        while authored.Contains(member) {
            member = prefix + suffix.ToString(CultureInfo.InvariantCulture)
            suffix++
        }
        return member
    }

    internal func Include(schema JsonElement, anchor JsonElement?) {
        let (openExtras, mixed) = Collect(schema, anchor, true, false)
        // An omitted additionalProperties only broadens a competing map arm,
        // not an enclosing map restriction applied to every arm.
        if openExtras && mixed {
            conflictingAdditional = true
        }
    }

    private func ShapeTarget(schema JsonElement, keyword string, anchor JsonElement?) JsonElement? ->
        if protocolAssertions { AssertionTarget(references, schema, keyword, anchor) }
        else { Target(references, schema, keyword, anchor) }

    private func Collect(
        schema JsonElement, inheritedAnchor JsonElement?, required bool, alternative bool, conditional bool = false
    ) (bool, bool) {
        if opaqueRaw && IsRawJson(schema) {
            return (true, false)
        }
        let anchor = references.UpdateDynamicAnchor(schema, inheritedAnchor)
        let position = (schema, anchor)
        if (DeclaredTypes.ForWire(references, schema, anchor, nullableChoice, opaqueRaw) & DeclaredTypes.Object) == 0 {
            return (false, false)
        }
        if schema.ValueKind != JsonValueKind.Object || !active.Add(position) {
            return (true, false)
        }
        let extra = Field(schema, "additionalProperties")
        let hasPatterns = HasPatternProperties(schema)
        HasPatternValues = HasPatternValues || hasPatterns
        if conditional {
            let constrainsExtra = !AllowsAllPropertyValues(extra)
            if hasPatterns || constrainsExtra {
                let _ = conditionalMaps.Add(schema)
            }
            conditionalAdditional = conditionalAdditional || constrainsExtra
        }
        var openExtras = extra.ValueKind == JsonValueKind.Undefined || extra.ValueKind == JsonValueKind.True
        var mixed = false
        for keyword in []string{"$$ref", "$$recursiveRef"} {
            if Field(schema, keyword).ValueKind == JsonValueKind.String {
                if let resolved = ShapeTarget(schema, keyword, anchor) {
                    let (partOpen, partMixed) = Collect(resolved, anchor, required, alternative, conditional)
                    openExtras = openExtras && partOpen
                    mixed = mixed || partMixed
                }
            }
        }
        for key in []string{"allOf", "oneOf", "anyOf"} {
            if unconditionalOnly && key != "allOf" {
                continue
            }
            if let choice = nullableChoice {
                if key == choice.Keyword && choice.Site.Equals(schema) {
                    let (partOpen, partMixed) = Collect(choice.Branch, anchor, required, true, conditional)
                    openExtras = openExtras && partOpen
                    mixed = mixed || partMixed
                    continue
                }
            }
            if key == "oneOf" {
                if let selected = selectedUnion {
                    if selected.Equals(schema) {
                        continue
                    }
                }
            }
            let branches = Field(schema, key)
            if branches.ValueKind == JsonValueKind.Array {
                var openArm = false
                var constrainedArm = false
                let objectArms = List[JsonElement]()
                for part in branches.EnumerateArray() {
                    let (partOpen, partMixed) = Collect(part, anchor, required && key == "allOf", alternative || key != "allOf", conditional)
                    mixed = mixed || partMixed
                    if key == "allOf" {
                        openExtras = openExtras && partOpen
                    } else if (DeclaredTypes.ForWire(references, part, anchor, nullableChoice, opaqueRaw) & DeclaredTypes.Object) != 0 {
                        openArm = openArm || partOpen
                        constrainedArm = constrainedArm || !partOpen
                        if !conditional {
                            objectArms.Add(part)
                        }
                    }
                }
                if key != "allOf" && (openArm || constrainedArm) {
                    openExtras = openExtras && openArm
                    mixed = mixed || (openArm && constrainedArm)
                }
                if objectArms.Count > 1 {
                    CompareMapAlternatives(objectArms, anchor)
                }
            }
        }
        if !unconditionalOnly {
            for key in []string{"dependentSchemas", "dependencies"} {
                let branches = Field(schema, key)
                if branches.ValueKind == JsonValueKind.Object {
                    for branch in branches.EnumerateObject() {
                        let _ = Collect(branch.Value, anchor, false, true, true)
                    }
                }
            }
        }
        if let maps = legacyCallbacks {
            let callbacks = Field(schema, "callbacks")
            if callbacks.ValueKind == JsonValueKind.Object {
                maps.Add((callbacks, anchor))
            }
        }
        let properties = Field(schema, "properties")
        if properties.ValueKind == JsonValueKind.Object {
            for property in properties.EnumerateObject() {
                if !Declarations.ContainsKey(property.Name) {
                    Declarations.Add(property.Name, List[(JsonElement, JsonElement, JsonElement?)]())
                }
                let declarations = Declarations[property.Name]
                declarations.Add((property.Value, schema, anchor))
                if conditional {
                    let _ = conditionalFields.Add(property.Name)
                    // Track the wire name without adopting a schema that may not apply.
                    if Fields.TryAdd(property.Name, default(JsonElement)) {
                        Anchors[property.Name] = nil
                    }
                    continue
                }
                if Fields.TryGetValue(property.Name, out let previous) && previous.ValueKind != JsonValueKind.Undefined &&
                   !EquivalentField(previous, Anchors[property.Name], property.Value, anchor) {
                    let _ = ConflictingFields.Add(property.Name)
                }
                if ConflictingFields.Contains(property.Name) && (alternative || alternativeFields.Contains(property.Name)) {
                    let _ = ConflictingAlternatives.Add(property.Name)
                }
                if alternative {
                    let _ = alternativeFields.Add(property.Name)
                }
                Fields[property.Name] = property.Value
                Anchors[property.Name] = anchor
            }
        }
        if !conditional && extra.ValueKind != JsonValueKind.Undefined &&
           (extra.ValueKind != JsonValueKind.True || Additional.ValueKind == JsonValueKind.Undefined) {
            // True opts into extension data but doesn't constrain map values.
            if Additional.ValueKind != JsonValueKind.Undefined && Additional.ValueKind != JsonValueKind.True &&
               !EquivalentField(Additional, AdditionalAnchor, extra, anchor) {
                conflictingAdditional = true
            }
            Additional = extra
            AdditionalAnchor = anchor
        }
        let names = Field(schema, "required")
        if required && names.ValueKind == JsonValueKind.Array {
            for item in names.EnumerateArray() {
                let _ = Required.Add(item.GetString()!!)
            }
        }
        let _ = active.Remove(position)
        return (openExtras, mixed)
    }

    private func CompareMapAlternatives(arms List[JsonElement], anchor JsonElement?) {
        let path = HashSet[(JsonElement, JsonElement?)]()
        let alternatives = List[MapChoiceScope]()
        for arm in arms {
            let summary = MapChoiceScope()
            CollectMapChoice(arm, anchor, summary, path)
            alternatives.Add(summary)
        }
        let enclosing = MapChoiceScope()
        for (outer, outerAnchor) in active {
            CollectMapChoice(outer, outerAnchor, enclosing, path, false)
        }
        for arm in alternatives {
            CompareNamedFields(arm, arm, alternatives, enclosing)
        }
    }

    private func CompareNamedFields(
        summary MapChoiceScope, ownArm MapChoiceScope, alternatives List[MapChoiceScope], enclosing MapChoiceScope
    ) {
        if !summary.AdmitsObject {
            return
        }
        for (wire, field, anchor) in summary.Fields {
            if ConstrainsField(enclosing, wire, field, anchor) {
                continue
            }
            if alternatives.Any(other -> other != ownArm && HasCompetingMap(other, wire, field, anchor)) {
                let _ = ConflictingFields.Add(wire)
            }
        }
        for choices in summary.Choices {
            for child in choices {
                CompareNamedFields(child, ownArm, alternatives, enclosing)
            }
        }
    }

    private func HasCompetingMap(summary MapChoiceScope, wire string, field JsonElement, anchor JsonElement?) bool {
        if !summary.AllowsObject || ConstrainsField(summary, wire, field, anchor) {
            return false
        }
        // An entire object arm is open unless a conjunct constrains the key.
        // Each nested choice needs an arm that can still supply an incompatible value.
        return summary.Choices.All(choices -> choices.Any(child -> HasCompetingMap(child, wire, field, anchor)))
    }

    private func ConstrainsField(summary MapChoiceScope, wire string, field JsonElement, anchor JsonElement?) bool {
        // An applicable exact rule also constrains every nested choice in this scope.
        return summary.Fields.Any(entry -> entry.Item1 == wire) ||
            summary.Maps.Any(rule -> RestrictsAdditionalField(rule.Item1, rule.Item2, wire, field, anchor))
    }

    private func RestrictsAdditionalField(
        site JsonElement, siteAnchor JsonElement?, wire string, field JsonElement, anchor JsonElement?
    ) bool {
        if !HasNoNamedProperty(site, wire) {
            return false
        }
        let extras = Field(site, "additionalProperties")
        let patterns = Field(site, "patternProperties")
        if extras.ValueKind == JsonValueKind.False {
            return patterns.ValueKind == JsonValueKind.Undefined ||
                (patterns.ValueKind == JsonValueKind.Object &&
                 !patterns.EnumerateObject().Any(pattern -> PatternMayMatch(pattern.Name, wire)))
        }
        return patterns.ValueKind == JsonValueKind.Undefined && EquivalentField(extras, siteAnchor, field, anchor)
    }

    private func CollectMapChoice(
        schema JsonElement, inheritedAnchor JsonElement?, summary MapChoiceScope,
        path HashSet[(JsonElement, JsonElement?)], includeChoices bool = true
    ) {
        if opaqueRaw && IsRawJson(schema) { return }
        if (DeclaredTypes.ForWire(references, schema, inheritedAnchor, opaqueRaw: opaqueRaw) & DeclaredTypes.Object) == 0 {
            summary.AllowsObject = false
            return
        }
        let anchor = references.UpdateDynamicAnchor(schema, inheritedAnchor)
        let position = (schema, anchor)
        if schema.ValueKind != JsonValueKind.Object || path.Contains(position) || !summary.Seen.Add(position) {
            return
        }
        let _ = path.Add(position)
        try {
            let properties = Field(schema, "properties")
            if properties.ValueKind == JsonValueKind.Object {
                for property in properties.EnumerateObject() {
                    summary.Fields.Add((property.Name, property.Value, anchor))
                }
            }
            let extras = Field(schema, "additionalProperties")
            if extras.ValueKind == JsonValueKind.Object || extras.ValueKind == JsonValueKind.False {
                summary.Maps.Add((schema, anchor))
            }
            for keyword in []string{"$$ref", "$$recursiveRef"} {
                if Field(schema, keyword).ValueKind == JsonValueKind.String {
                    if let target = ShapeTarget(schema, keyword, anchor) {
                        CollectMapChoice(target, anchor, summary, path, includeChoices)
                    }
                }
            }
            for key in []string{"allOf", "oneOf", "anyOf"} {
                let branches = Field(schema, key)
                if (includeChoices || key == "allOf") && branches.ValueKind == JsonValueKind.Array {
                    let choices = List[MapChoiceScope]()
                    for branch in branches.EnumerateArray() {
                        if key == "allOf" {
                            CollectMapChoice(branch, anchor, summary, path, includeChoices)
                        } else {
                            let choice = MapChoiceScope()
                            CollectMapChoice(branch, anchor, choice, path)
                            choices.Add(choice)
                        }
                    }
                    if key != "allOf" && choices.Count > 0 {
                        summary.Choices.Add(choices)
                    }
                }
            }
        } finally {
            let _ = path.Remove(position)
        }
    }

    private func HasNoNamedProperty(site JsonElement, wire string) bool ->
        Field(Field(site, "properties"), wire).ValueKind == JsonValueKind.Undefined

    internal func EquivalentField(first JsonElement, firstAnchor JsonElement?, second JsonElement, secondAnchor JsonElement?) bool {
        // Equal schema text can refer to different definitions in another resource.
        return (first.Equals(second) || JsonElement.DeepEquals(first, second)) &&
            (((first.Equals(second) || references.SameResource(first, second)) &&
              references.AnchorPath(firstAnchor) == references.AnchorPath(secondAnchor)) || !UsesReference(first))
    }

    private func UsesReference(schema JsonElement) bool {
        if schema.ValueKind == JsonValueKind.Object {
            for entry in schema.EnumerateObject() {
                if entry.Name == "$$ref" || entry.Name == "$$recursiveRef" || UsesReference(entry.Value) {
                    return true
                }
            }
        } else if schema.ValueKind == JsonValueKind.Array {
            for item in schema.EnumerateArray() {
                if UsesReference(item) {
                    return true
                }
            }
        }
        return false
    }
}

internal class MapChoiceScope {
    internal let Seen HashSet[(JsonElement, JsonElement?)] = HashSet[(JsonElement, JsonElement?)]()
    internal let Fields List[(string, JsonElement, JsonElement?)] = List[(string, JsonElement, JsonElement?)]()
    internal let Maps List[(JsonElement, JsonElement?)] = List[(JsonElement, JsonElement?)]()
    internal let Choices List[List[MapChoiceScope]] = List[List[MapChoiceScope]]()
    internal var AllowsObject bool = true
    internal prop AdmitsObject bool -> AllowsObject && Choices.All(choices -> choices.Any(child -> child.AdmitsObject))
}

internal class RpcLeaf {
    internal let Schema JsonElement
    internal let SchemaPath string
    internal let Scope string
    internal prop Direction RpcDirection -> ProtocolV1.Direction(Scope)
    internal let Path string
    internal let Method string
    internal var TypeStem string
    internal var SharedParamsType string? = nil
    internal var SharedResultType string? = nil
    internal prop ParamsName string -> SharedParamsType ?? (TypeStem + "Params")
    internal prop ResultName string -> SharedResultType ?? (TypeStem + "Result")
    internal let HasParams bool
    internal let Notification bool
    internal let NullableResult bool
    internal let Visibility string
    internal let Experimental bool
    internal let Handling string

    internal init(group string, schemaPath string, schema JsonElement, references ApiReferences) {
        Schema = schema
        SchemaPath = schemaPath
        Scope = group
        Method = Text(schema, "rpcMethod")
        Path = if group == "session" { Method.Substring("session.".Length) } else { Method }
        TypeStem = Identifier(Method)
        HasParams = Field(schema, "params").ValueKind != JsonValueKind.Undefined
        Notification = Field(schema, "notification").ValueKind == JsonValueKind.True
        NullableResult = AllowsNull(references, Field(schema, "result"), nil)
        Visibility = if Text(schema, "visibility") == "internal" { "internal" } else { "public" }
        Experimental = Text(schema, "stability") == "experimental"
        Handling = if Text(schema, "handling") == "engine" { "engine" } else { "router" }
    }
}

func RpcMethods(api JsonElement, references ApiReferences) []RpcLeaf {
    let methods = Dictionary[(RpcDirection, string), RpcLeaf]()
    for group in []string{"server", "session", "clientSession", "clientGlobal"} {
        CollectMethods(group, "/$group", Field(api, group), methods, references)
    }
    for leaf in methods.Values {
        if leaf.Direction == RpcDirection.Outgoing && methods.ContainsKey((RpcDirection.Incoming, leaf.Method)) {
            // Identifier emits only alphanumerics. Delimit the synthetic stem
            // so neither ordinary DTOs nor their derived helper names can claim it.
            leaf.TypeStem = "Outgoing_${leaf.TypeStem}_"
        }
    }
    return methods.Values.OrderBy(leaf -> leaf.Method, StringComparer.Ordinal).ThenBy(leaf -> leaf.Direction).ToArray()
}

func CollectMethods(group string, path string, node JsonElement, methods Dictionary[(RpcDirection, string), RpcLeaf], references ApiReferences) {
    for item in node.EnumerateObject() {
        let here = "$path/${SchemaRules.Escape(item.Name)}"
        if Text(item.Value, "rpcMethod") == "" {
            CollectMethods(group, here, item.Value, methods, references)
        } else {
            let leaf = RpcLeaf(group, here, item.Value, references)
            if !methods.TryAdd((leaf.Direction, leaf.Method), leaf) {
                throw InvalidDataException("Duplicate wire method '${leaf.Method}' in the same direction.")
            }
        }
    }
}
