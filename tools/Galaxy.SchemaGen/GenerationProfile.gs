package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Linq
import System.Text.Json

internal shared class GenerationProfile {
    private let WriterAssertions JsonElement = AssertionShape(JsonElement.Parse(
        "{\"type\":\"object\",\"required\":[\"type\",\"data\",\"id\",\"timestamp\",\"parentId\"]," +
        "\"properties\":{" +
        "\"type\":{\"type\":\"string\",\"minLength\":1}," +
        "\"data\":{\"type\":\"object\"},\"ephemeral\":{\"type\":\"boolean\"},\"agentId\":{\"type\":\"string\"}," +
        "\"id\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$$\"}," +
        "\"timestamp\":{\"type\":\"string\",\"format\":\"date-time\",\"pattern\":\"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\\\.[0-9]{3}Z$$\"}," +
        "\"parentId\":{\"type\":[\"string\",\"null\"],\"pattern\":\"^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$$\"}," +
        "\"checkpoint\":{\"type\":\"boolean\"}}," +
        "\"propertyNames\":{\"not\":{\"enum\":[\"galaxyArchive\",\"galaxyTranscript\",\"galaxyTrajectory\"]}}}"))

    internal func Check(inputs SchemaInputs) {
        AdmissionBranch.Check(inputs.References, inputs.Errors)
        let sites = List[(JsonElement, string)]()
        for file in []string{"api.schema.json", "session-events.schema.json", "lifecycle-diagnostics.schema.json", "remote.schema.json"} {
            if inputs.Documents.TryGetValue(file, out let root) {
                let rpcGroups = if file is "api.schema.json" or "remote.schema.json" {
                    HashSet[string](CompatSchemaIndex.ApiGroupNames(root, file == "remote.schema.json"), StringComparer.Ordinal)
                } else { nil }
                Walk(root, "$file#", true, sites, inputs.Errors, rpcGroups: rpcGroups)
            }
        }
        for (root, path) in inputs.References.ContractRoots {
            Walk(root, path, false, sites, inputs.Errors)
        }
        let visible = HashSet[JsonElement](sites.Select(site -> site.Item1))
        let references = inputs.References
        let document = inputs.Documents["session-events.schema.json"]
        let (envelope, _, _) = SpecialEventDefinition(document, "SessionEventEnvelope")
        let (dispatch, _, _) = SpecialEventDefinition(document, "SessionEvent")
        let variants = HashSet[JsonElement]()
        for container in []JsonElement{document, dispatch, envelope} {
            let arms = Field(container, "oneOf")
            if arms.ValueKind != JsonValueKind.Array || IsRawJson(container) { continue }
            for arm in arms.EnumerateArray() {
                if RefArm(arm) {
                    if let variant = references.Resolve(arm, Field(arm, "$$ref")) {
                        let _ = variants.Add(variant)
                    }
                }
            }
        }
        CheckWriter(document, inputs.Errors)
        for (node, path) in sites {
            if HostEventProfile.Owns(path) { continue }
            if IsRawJson(node) {
                if path is "session-events.schema.json#/definitions/SessionEventEnvelope" or
                           "session-events.schema.json#/$$defs/SessionEventEnvelope" or
                           "session-events.schema.json#/definitions/SessionEvent" or
                           "session-events.schema.json#/$$defs/SessionEvent" {
                    Error(inputs.Errors, "$path/x-raw-json", "the protocol event envelope and dispatch union cannot be opaque")
                }
                continue
            }
            let reference = Field(node, "$$ref")
            if reference.ValueKind != JsonValueKind.Undefined {
                let target = references.Resolve(node, reference)
                if target == nil || !visible.Contains(target.Value) {
                    Error(inputs.Errors, "$path/$$ref", "reference must target a visible definition", "SG026")
                } else if NullArm(target.Value) {
                    Error(inputs.Errors, "$path/$$ref", "the null arm of a nullable reference is not a standalone type", "SG026")
                } else if ReferenceCycle(references, node) {
                    Error(inputs.Errors, "$path/$$ref", "reference aliases must resolve to a typed schema", "SG026")
                }
            }
            let publicItems = Field(node, "x-public-items")
            if publicItems.ValueKind == JsonValueKind.String {
                let target = references.Resolve(node, publicItems)
                if target == nil || !visible.Contains(target.Value) || NullArm(target.Value) {
                    Error(inputs.Errors, "$path/x-public-items", "reference must target a visible item definition", "SG026")
                }
            }
            if Field(node, "allOf").ValueKind == JsonValueKind.Array {
                CheckComposition(references, node, path, inputs.Errors,
                    variants.Contains(node) && EventVariantProperties(references, node, envelope).ValueKind == JsonValueKind.Object)
            }
            if Field(node, "oneOf").ValueKind == JsonValueKind.Array {
                CheckUnion(references, node, path, inputs.Errors, envelope)
            }
        }
        if inputs.Errors.Count == 0 {
            let checkedExtras = HashSet[JsonElement]()
            CheckEventEnvelope(document, references, inputs.Errors, checkedExtras, variants)
            for (root, path) in sites {
                if !IsRawJson(root) && !HostEventProfile.Owns(path) {
                    CheckRepresentation(references, root, path, inputs.Errors)
                    let composed = Field(root, "allOf").ValueKind == JsonValueKind.Array
                    let aliasWithDependencies = Field(root, "$$ref").ValueKind == JsonValueKind.String &&
                        Field(root, "dependentRequired").ValueKind == JsonValueKind.Object &&
                        (DeclaredTypes.ForWire(references, root, nil, opaqueRaw: true) & DeclaredTypes.Object) != 0
                    if !root.Equals(document) && (composed || Text(root, "type") == "object" || aliasWithDependencies) {
                        let shape = ObjectShape(references, root, unconditionalOnly: true, opaqueRaw: true)
                        if composed { CheckComposedExtras(references, root, inputs.Errors) }
                        if shape.Fields.Count > 0 {
                            CheckTypedExtras(references, root, inputs.Errors, checkedExtras)
                        }
                        let parent = path.LastIndexOf('/')
                        let inline = parent >= 0 && path.Substring(0, parent).EndsWith("/allOf", StringComparison.Ordinal)
                        if !inline && !variants.Contains(root) {
                            CheckObjectRequirements(references, root, shape, inputs.Errors)
                        }
                    }
                }
            }
            for (root, path) in references.ContractRoots {
                if !IsRawJson(root) && path.EndsWith("/params", StringComparison.Ordinal) && AllowsNull(references, root, nil) &&
                   !IsRawJson(ResolveSchema(references, root)) {
                    Error(inputs.Errors, "$path/type", "nullable RPC parameters are not supported")
                }
            }
        }
    }

    private func CheckWriter(document JsonElement, errors List[string]) {
        let (writer, location, duplicate) = SpecialEventDefinition(document, "SessionEventWriterEnvelope")
        if duplicate {
            Error(errors, "session-events.schema.json#/$$defs/SessionEventWriterEnvelope",
                  "writer envelope is already declared in definitions")
        } else if writer.ValueKind == JsonValueKind.Object {
            if let mismatch = AssertionDifference(WriterAssertions, AssertionShape(writer), "session-events.schema.json#$location") {
                Error(errors, mismatch, "assertions must match the canonical event writer schema")
            }
        }
    }

    private func CheckEventEnvelope(document JsonElement, references ApiReferences, errors List[string],
                                    checkedExtras HashSet[JsonElement], variants HashSet[JsonElement]) {
        let (dispatch, dispatchLocation, _) = SpecialEventDefinition(document, "SessionEvent")
        if dispatch.ValueKind == JsonValueKind.Object && Field(dispatch, "oneOf").ValueKind != JsonValueKind.Array {
            Error(errors, "session-events.schema.json#$dispatchLocation", "SessionEvent must declare its dispatch choice directly")
        }
        let (envelope, envelopeLocation, _) = SpecialEventDefinition(document, "SessionEventEnvelope")
        if envelope.ValueKind != JsonValueKind.Undefined {
            let resolved = ResolveSchema(references, envelope)
            if IsRawJson(resolved) || DeclaredTypes.ForWire(references, envelope, nil) != DeclaredTypes.Object ||
               (!envelope.Equals(resolved) && Field(resolved, "oneOf").ValueKind == JsonValueKind.Array) {
                Error(errors, references.PathOf(resolved), "event envelope must describe objects")
                return
            }
        }
        let common = ObjectShape(references, envelope, unconditionalOnly: true, opaqueRaw: true)
        if common.Fields.TryGetValue("ephemeral", out let ephemeral) {
            CheckInlineMember(references, ephemeral, "ephemeral", true, errors)
        }
        if HasEventDispatch(document, dispatch, envelope) {
            for wire in []string{"type", "data"} {
                if !common.Fields.ContainsKey(wire) || !common.Required.Contains(wire) {
                    let owner = ResolveSchema(references, envelope)
                    let path = if owner.ValueKind == JsonValueKind.Undefined {
                        "session-events.schema.json#$envelopeLocation"
                    } else { references.PathOf(owner) }
                    Error(errors, "$path/required", "the shared event envelope must declare and require '$wire'")
                }
            }
        }
        CheckEventRoot(document, dispatch, envelope, common, variants, references, errors)
        if common.Fields.TryGetValue("type", out let tag) {
            let tagType = ResolveSchema(references, tag, common.Anchors.GetValueOrDefault("type"))
            if IsRawJson(tagType) || Text(tagType, "type") != "string" {
                Error(errors, references.PathOf(tag), "the shared event envelope tag must be a non-opaque string")
            }
        }
        if common.Fields.TryGetValue("data", out let data) &&
           !IsRawJson(ResolveSchema(references, data, common.Anchors.GetValueOrDefault("data"))) {
            Error(errors, references.PathOf(data), "the shared event envelope's data member must be explicitly opaque")
        }
        CheckTypedExtras(references, envelope, errors, checkedExtras)
        CheckVariantEnvelopes(document, dispatch, envelope, common, references, errors)
    }

    private func CheckEventRoot(document JsonElement, dispatch JsonElement, envelope JsonElement, common ObjectShape, variants HashSet[JsonElement],
                                references ApiReferences, errors List[string]) {
        let root = ObjectShape(references, document, unconditionalOnly: true, opaqueRaw: true)
        let projections = List[(ObjectShape, bool)]()
        let sharedExtras = SharedEventPreservesExtras(common)
        for variant in variants {
            if EventMarkers(references, variant).Internal {
                projections.Add((common, sharedExtras))
            } else {
                let shape = ObjectShape(references, variant, unconditionalOnly: true, opaqueRaw: true)
                projections.Add((shape, sharedExtras || EventVariantPreservesExtras(references, variant, envelope)))
            }
        }
        let useSharedEnvelope = projections.Count == 0 || Field(document, "events").ValueKind == JsonValueKind.Object
        if useSharedEnvelope {
            projections.Add((common, sharedExtras))
        }
        let emitter = WireEmitter("SessionEventsJsonContext", HashSet[string](StringComparer.Ordinal), references)
        for (wire, declarations) in root.Declarations {
            for (field, _, anchor) in declarations {
                let projected = if wire == "data" { field.Equals(common.Fields.GetValueOrDefault(wire)) }
                    else { projections.All(projection -> {
                        let shape = projection.Item1
                        let owner = if common.Fields.ContainsKey(wire) { common } else { shape }
                        return owner.Fields.TryGetValue(wire, out let other) &&
                            (!root.Required.Contains(wire) || shape.Required.Contains(wire)) &&
                            (field.Equals(other) ||
                             emitter.SameMemberRepresentation(document, wire, field, anchor, other, owner.Anchors.GetValueOrDefault(wire)))
                    }) }
                if !projected {
                    Error(errors, references.PathOf(field), "root event member is not projected by the generated envelope and variants; declare it on SessionEventEnvelope or the applicable variants")
                }
            }
        }
        let sharedSites = HashSet[JsonElement](EventSites(references, envelope, nil, opaqueRaw: true).Select(site -> site.Item1))
        for (site, _) in EventSites(references, document, nil, opaqueRaw: true) {
            if sharedSites.Contains(site) { continue }
            let path = references.PathOf(site)
            let extra = Field(site, "additionalProperties")
            if extra.ValueKind is JsonValueKind.True or JsonValueKind.Object {
                Error(errors, "$path/additionalProperties", "root event extension data is not projected; declare it on SessionEventEnvelope or the applicable variants")
            }
            let required = Field(site, "required")
            if required.ValueKind == JsonValueKind.Array {
                for i in Enumerable.Range(0, required.GetArrayLength()) {
                    let wire = required[i].GetString()!!
                    if !root.Fields.ContainsKey(wire) &&
                       !projections.All(projection -> projection.Item1.Fields.ContainsKey(wire) && projection.Item1.Required.Contains(wire)) {
                        Error(errors, "$path/required/$i", "root event requirement is not projected; declare it on SessionEventEnvelope or the applicable variants")
                    }
                }
            }
        }

        let dispatchSites = HashSet[JsonElement]([]JsonElement{document, dispatch, envelope})
        let sharedDependencies = EventDependencySites(references, envelope, nil, dispatchSites)
        let legacyDefaults = if HasEventDispatch(document, dispatch, envelope) { default(JsonElement) } else { EventEnvelopeDefaults() }
        if useSharedEnvelope {
            for site in sharedDependencies {
                CheckProjectedDependencies(references, site, wire -> ProjectsEventMember(common, sharedExtras, wire) ||
                    Field(legacyDefaults, wire).ValueKind != JsonValueKind.Undefined, errors)
            }
        }
        for site in EventDependencySites(references, document, nil, dispatchSites) {
            if sharedDependencies.Contains(site) { continue }
            CheckProjectedDependencies(references, site, wire -> projections.All(projection ->
                ProjectsEventMember(projection.Item1, projection.Item2, wire) ||
                    Field(legacyDefaults, wire).ValueKind != JsonValueKind.Undefined), errors)
        }
    }

    // At event-record level the converter projects even an opaque root reference.
    // Dispatch branches are checked separately against their own projections.
    private func EventDependencySites(references ApiReferences, root JsonElement, anchor JsonElement?,
                                      dispatchSites HashSet[JsonElement]) HashSet[JsonElement] {
        let sites = HashSet[JsonElement]()
        let seen = HashSet[(JsonElement, JsonElement?)]()
        let pending = Stack[(JsonElement, JsonElement?)]()
        pending.Push((root, anchor))
        while pending.TryPop(out let node) {
            for (site, binding) in EventSites(references, node.Item1, node.Item2) {
                if !seen.Add((site, binding)) { continue }
                let _ = sites.Add(site)
                for keyword in []string{"anyOf", "oneOf"} {
                    if keyword == "oneOf" && dispatchSites.Contains(site) { continue }
                    let arms = Field(site, keyword)
                    if arms.ValueKind == JsonValueKind.Array {
                        for arm in arms.EnumerateArray() { pending.Push((arm, binding)) }
                    }
                }
                if HasApplicableConditional(site) {
                    pending.Push((Field(site, "then"), binding))
                    pending.Push((Field(site, "else"), binding))
                }
                for keyword in []string{"dependentSchemas", "dependencies"} {
                    let schemas = Field(site, keyword)
                    if schemas.ValueKind == JsonValueKind.Object {
                        for schema in schemas.EnumerateObject() { pending.Push((schema.Value, binding)) }
                    }
                }
            }
        }
        return sites
    }

    // The generated shared envelope always has named fields, even in legacy bundles.
    private func SharedEventPreservesExtras(common ObjectShape) bool ->
        common.RequiresRawAdditional() || (common.Additional.ValueKind is JsonValueKind.True or JsonValueKind.Object)

    private func ProjectsEventMember(shape ObjectShape, preservesExtras bool, wire string) bool ->
        shape.Fields.ContainsKey(wire) || (preservesExtras && !IsPrivateEventMember(wire))

    private func CheckVariantEnvelopes(document JsonElement, dispatch JsonElement, envelope JsonElement,
                                       common ObjectShape, references ApiReferences, errors List[string]) {
        let reported = HashSet[JsonElement]()
        let emitter = WireEmitter("SessionEventsJsonContext", HashSet[string](StringComparer.Ordinal), references)
        let dispatchSites = HashSet[JsonElement]([]JsonElement{document, dispatch, envelope})
        for container in []JsonElement{document, dispatch, envelope} {
            let arms = Field(container, "oneOf")
            if arms.ValueKind != JsonValueKind.Array { continue }
            let anchor = references.UpdateDynamicAnchor(container, nil)
            for arm in arms.EnumerateArray() {
                let declaration = ResolveSchema(references, arm, anchor)
                let own = EventVariantProperties(references, declaration, envelope)
                let properties = Field(own, "properties")
                if properties.ValueKind != JsonValueKind.Object { continue }
                let variant = ObjectShape(references, arm, anchor, unconditionalOnly: true, opaqueRaw: true)
                for site in (if own.Equals(declaration) { []JsonElement{own} } else { []JsonElement{declaration, own} }) {
                    let required = Field(site, "required")
                    if required.ValueKind != JsonValueKind.Array { continue }
                    var i = 0
                    for entry in required.EnumerateArray() {
                        let wire = entry.GetString()!!
                        if Field(properties, wire).ValueKind == JsonValueKind.Undefined &&
                           common.Fields.ContainsKey(wire) && !common.Required.Contains(wire) && reported.Add(entry) {
                            Error(errors, "${references.PathOf(site)}/required/$i",
                                "event variant cannot require optional shared envelope field '$wire'")
                        }
                        i++
                    }
                }
                let undeclared = variant.Required.Where(wire -> !variant.Fields.ContainsKey(wire)).Order(StringComparer.Ordinal).ToArray()
                if undeclared.Length > 0 {
                    Error(errors, references.PathOf(declaration), "event variant requires fields with no inherited or own schema: ${string.Join(", ", undeclared)}")
                }
                let internalEvent = EventMarkers(references, declaration).Internal
                let projection = if internalEvent { common } else { variant }
                let preservesExtras = SharedEventPreservesExtras(common) ||
                    (!internalEvent && EventVariantPreservesExtras(references, declaration, envelope))
                for site in EventDependencySites(references, declaration, anchor, dispatchSites) {
                    CheckProjectedDependencies(references, site, wire -> ProjectsEventMember(projection, preservesExtras, wire), errors)
                }
                for property in properties.EnumerateObject() {
                    let wire = property.Name
                    let field = property.Value
                    if wire is "type" or "data" { continue }
                    if !common.Fields.TryGetValue(wire, out let sharedField) { continue }
                    let sharedAnchor = common.Anchors.GetValueOrDefault(wire)
                    let variantAnchor = variant.Anchors.GetValueOrDefault(wire)
                    let pin = wire == "ephemeral" &&
                              DeclaredTypes.ForWire(references, sharedField, sharedAnchor, opaqueRaw: true) == DeclaredTypes.Boolean &&
                              IsBooleanPin(references, field, variantAnchor)
                    if pin || !reported.Add(field) { continue }
                    if common.Required.Contains(wire) != variant.Required.Contains(wire) ||
                       !emitter.SameMemberRepresentation(document, wire, sharedField, sharedAnchor, field, variantAnchor) {
                        Error(errors, references.PathOf(field), "variant field must match the shared envelope's generated representation and requiredness")
                    } else {
                        Error(errors, references.PathOf(field), "property also declared by the shared event envelope")
                    }
                }
            }
        }
    }

    private func IsBooleanPin(references ApiReferences, field JsonElement, anchor JsonElement?) bool ->
        EventSites(references, field, anchor, requireReferences: false)
            .Any(site -> SchemaRules.IsBoolean(Field(site.Item1, "const")))

    // JSON extension data on a DTO cannot use the typed dictionary emitted for map-only objects.
    private func CheckTypedExtras(references ApiReferences, node JsonElement, errors List[string], checkedExtras HashSet[JsonElement]) {
        let pending = Stack[JsonElement]()
        pending.Push(node)
        while pending.TryPop(out let site) {
            let owner = ResolveSchema(references, site)
            if IsRawJson(owner) || !checkedExtras.Add(owner) {
                continue
            }
            let extra = Field(owner, "additionalProperties")
            if TypedExtra(references, extra) {
                Error(errors, references.PathOf(extra), "typed additionalProperties require a map-only object; mark extra values x-raw-json: true on a DTO")
            }
            let parts = Field(owner, "allOf")
            if parts.ValueKind == JsonValueKind.Array {
                for part in parts.EnumerateArray() {
                    pending.Push(part)
                }
            }
        }
    }

    private func CheckObjectRequirements(references ApiReferences, node JsonElement, shape ObjectShape, errors List[string]) {
        if shape.HasExtensionData || (shape.Fields.Count == 0 && shape.Additional.ValueKind != JsonValueKind.False) {
            return
        }
        for (site, _) in EventSites(references, node, nil, opaqueRaw: true) {
            CheckProjectedDependencies(references, site, wire -> shape.Fields.ContainsKey(wire), errors)
            let required = Field(site, "required")
            if required.ValueKind != JsonValueKind.Array { continue }
            for i in Enumerable.Range(0, required.GetArrayLength()) {
                if !shape.Fields.ContainsKey(required[i].GetString()!!) {
                    let path = references.PathOf(site)
                    let diagnostic = "SG028 $path/required/$i: required field has no generated property or extension data."
                    if !errors.Contains(diagnostic) { errors.Add(diagnostic) }
                }
            }
        }
    }

    private func CheckProjectedDependencies(references ApiReferences, site JsonElement, projected Func[string, bool],
                                            errors List[string]) {
        for keyword in []string{"dependentRequired", "dependencies"} {
            let dependencies = Field(site, keyword)
            if dependencies.ValueKind != JsonValueKind.Object { continue }
            for dependency in dependencies.EnumerateObject() {
                if dependency.Value.ValueKind != JsonValueKind.Array { continue }
                if !projected(dependency.Name) || dependency.Value.EnumerateArray().Any(name -> !projected(name.GetString()!!)) {
                    let here = "${references.PathOf(site)}/$keyword/${SchemaRules.Escape(dependency.Name)}"
                    let diagnostic = "SG028 $here: dependent required fields must have generated properties or extension data."
                    if !errors.Contains(diagnostic) { errors.Add(diagnostic) }
                }
            }
        }
    }

    private func CheckRepresentation(references ApiReferences, node JsonElement, path string, errors List[string]) {
        let properties = Field(node, "properties")
        if properties.ValueKind == JsonValueKind.Object {
            for member in properties.EnumerateObject() {
                CheckInlineMember(references, member.Value, member.Name, ProjectsMoneyMember(member.Name), errors)
            }
        }
        let resolved = ResolveSchema(references, node)
        if !node.Equals(resolved) && !IsRawJson(resolved) && Field(resolved, "oneOf").ValueKind == JsonValueKind.Array &&
           Field(node, "dependentRequired").ValueKind == JsonValueKind.Object {
            Error(errors, "$path/dependentRequired", "dependentRequired cannot constrain an alias of a discriminated union; declare it on the applicable variants")
        }
        if !node.Equals(resolved) && !IsRawJson(resolved) && Field(resolved, "anyOf").ValueKind == JsonValueKind.Array {
            for field in node.EnumerateObject() {
                if IsValueConstraint(field.Name) {
                    Error(errors, "$path/${SchemaRules.Escape(field.Name)}", "assertions cannot narrow a nullable reference choice")
                }
            }
        }
        for key in []string{"x-type", "x-money", "money"} {
            let marker = Field(node, key)
            if marker.ValueKind == JsonValueKind.Undefined {
                continue
            }
            if (key == "x-type" && !(Text(node, key) is "int64" or "uint64" or "decimal" or "money")) ||
               (key != "x-type" && !SchemaRules.IsBoolean(marker)) {
                Error(errors, "$path/$key", "invalid numeric representation annotation")
                continue
            }
            let (branch, anchor) = ValueBranch(references, node, nil)
            let target = ResolveSchema(references, branch, anchor)
            if IsRawJson(target) || !(SchemaType(target) is "integer" or "number") {
                Error(errors, "$path/$key", "numeric representation requires a numeric schema")
            }
        }
    }

    private func MemberReference(field JsonElement) JsonElement? ->
        if Field(field, "$$ref").ValueKind == JsonValueKind.String { field }
        else { NullableReferenceArm(Field(field, "anyOf")) }

    private func MemberReferencesPeer(references ApiReferences, reference JsonElement) bool {
        var site = reference
        let seen = HashSet[JsonElement]()
        while seen.Add(site) {
            if IsCrossDocumentRef(site) { return true }
            if let target = references.Resolve(site, Field(site, "$$ref")) {
                if !IsRawJson(target) {
                    if let next = MemberReference(target) {
                        site = next
                        continue
                    }
                }
            }
            break
        }
        return false
    }

    private func CheckInlineMember(references ApiReferences, field JsonElement, wire string,
                                    fixedRepresentation bool, errors List[string]) {
        if let reference = MemberReference(field) {
            if !fixedRepresentation {
                if IsRawJson(field) || !MemberReferencesPeer(references, reference) { return }
                let (branch, anchor) = ValueBranch(references, field, nil)
                let resolved = ResolveSchema(references, branch, anchor)
                if IsRawJson(resolved) ||
                   (ProjectedStringLiteral(resolved).State != StringLiteralState.Literal &&
                    ExplicitNumericRepresentation(field) == "") {
                    return
                }
            }
            Error(errors, "${references.PathOf(reference)}/$$ref", "author '$wire' inline to preserve its special generated representation")
        }
    }

    private func Walk(node JsonElement, path string, document bool, sites List[(JsonElement, string)],
                      errors List[string], arm bool = false, compositionMember bool = false, rpcGroups HashSet[string]? = nil) {
        if node.ValueKind != JsonValueKind.Object {
            Error(errors, path, "bare boolean schema requires an enclosing x-raw-json: true")
            return
        }
        sites.Add((node, path))
        if HostEventProfile.Owns(path) {
            if let mismatch = HostEventProfile.Check(node, path) {
                Error(errors, mismatch, "assertions must match the host event projection profile")
            }
            return
        }
        let raw = Field(node, "x-raw-json")
        if raw.ValueKind != JsonValueKind.Undefined {
            if raw.ValueKind != JsonValueKind.True || document || arm || compositionMember {
                Error(errors, "$path/x-raw-json", "expected true on a member or definition, not on a document or structural branch")
            }
            if IsRawJson(node) {
                return
            }
        }
        let type = Field(node, "type")
        let constValue = Field(node, "const")
        let values = Field(node, "enum")
        let extensible = Field(node, "x-extensible-enum")
        let nullablePrimitive = type.ValueKind == JsonValueKind.Array
        let objectAlternatives = path.StartsWith("session-events.schema.json#", StringComparison.Ordinal) && IsOpenObjectAlternatives(node)
        let nullableRef = Field(node, "anyOf").ValueKind != JsonValueKind.Undefined && !objectAlternatives
        let choice = Field(node, "oneOf").ValueKind != JsonValueKind.Undefined
        let composed = Field(node, "allOf").ValueKind != JsonValueKind.Undefined
        let refValue = Field(node, "$$ref").ValueKind != JsonValueKind.Undefined
        if nullablePrimitive && !PrimitiveNullable(type) {
            Error(errors, "$path/type", "expected one primitive type and null")
        }
        if constValue.ValueKind != JsonValueKind.Undefined &&
           (constValue.ValueKind != JsonValueKind.String ||
            (values.ValueKind == JsonValueKind.Array &&
             (values.GetArrayLength() != 1 || !JsonElement.DeepEquals(values[0], constValue)))) {
            Error(errors, "$path/const", "expected a string literal compatible with enum")
        }
        if values.ValueKind == JsonValueKind.Array &&
           (values.GetArrayLength() == 0 || !values.EnumerateArray().All(item -> item.ValueKind == JsonValueKind.String) ||
            values.EnumerateArray().Select(item -> item.GetString()).Distinct(StringComparer.Ordinal).Count() != values.GetArrayLength()) {
            Error(errors, "$path/enum", "expected distinct string enum values")
        }
        if (constValue.ValueKind != JsonValueKind.Undefined || values.ValueKind != JsonValueKind.Undefined) &&
           ((type.ValueKind != JsonValueKind.Undefined && Text(node, "type") != "string") ||
            nullableRef || choice || composed || refValue) {
            Error(errors, if constValue.ValueKind != JsonValueKind.Undefined { "$path/const" } else { "$path/enum" },
                  "string literals and enums cannot combine with another type, reference or choice")
        }
        if extensible.ValueKind != JsonValueKind.Undefined &&
           !(values.ValueKind == JsonValueKind.Array && values.GetArrayLength() >= 2 ||
             values.ValueKind == JsonValueKind.Undefined && Text(node, "type") == "string" &&
             constValue.ValueKind == JsonValueKind.Undefined && !nullableRef && !choice && !composed && !refValue) {
            Error(errors, "$path/x-extensible-enum", "requires an open string type or a string enum with at least two values")
        }
        if Text(node, "type") == "null" && !arm {
            Error(errors, "$path/type", "null is supported only as the null arm of a nullable reference")
        }
        if Text(node, "type") == "array" && Field(node, "items").ValueKind != JsonValueKind.Object {
            Error(errors, "$path/items", "arrays require one item schema (mark opaque items with x-raw-json: true)")
        }
        for field in node.EnumerateObject() {
            let key = field.Name
            let value = field.Value
            let here = "$path/${SchemaRules.Escape(key)}"
            if key == "x-discriminator" {
                if !choice || Text(node, key) != "type" {
                    Error(errors, here, "expected 'type' on a discriminated union")
                }
                continue
            }
            if key == "x-public-items" {
                let segments = path.Split('/')
                if !path.StartsWith("session-events.schema.json#/events/", StringComparison.Ordinal) ||
                   segments.Length != 5 || segments[3] != "properties" ||
                   Text(node, "type") != "array" || value.ValueKind != JsonValueKind.String {
                    Error(errors, here, "expected an item schema reference on a session event payload array")
                }
                continue
            }
            if key == "x-write-schema" {
                if !path.StartsWith("session-events.schema.json#/events/", StringComparison.Ordinal) ||
                   path.Split('/').Length != 3 || Text(value, "type") != "object" || IsRawJson(value) {
                    Error(errors, here, "expected a writer object schema on a session event payload")
                } else {
                    Walk(value, here, false, sites, errors)
                }
                continue
            }
            if key == "not" && ForbiddenRequiredMembers(node) != nil { continue }
            if (key is "if" or "then" or "else") &&
               path.StartsWith("session-events.schema.json#/events/", StringComparison.Ordinal) &&
               path.Split('/').Length == 3 && VersionedEventArray(node) != nil {
                if key != "if" { Walk(value, here, false, sites, errors) }
                continue
            }
            if (key is "if" or "then") && path.StartsWith("session-events.schema.json#", StringComparison.Ordinal) &&
               ConditionalStringMember(node) != nil { continue }
            if IsAnnotation(key) || key == "x-raw-json" {
                if key == "x-deprecated-since" && !IsDeprecationDate(value) {
                    Error(errors, here, "expected a date in yyyy-MM-dd form")
                }
                if key == "x-replaced-by" && (value.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(value.GetString())) {
                    Error(errors, here, "expected a nonempty replacement name")
                }
                continue
            }
            if document && ((key is "$$schema" or "$$id") || rpcGroups?.Contains(key) == true) {
                continue
            }
            if document && path == "remote.schema.json#" && (key is "x-protocol-version" or "protocolVersion") {
                if value.ValueKind != JsonValueKind.Number || !value.TryGetInt32(out _) {
                    Error(errors, here, "expected an integer remote protocol version")
                }
                continue
            }
            let definitions = key is "definitions" or "$$defs"
            if (nullableRef && key != "anyOf" && !definitions) ||
               (refValue && key != "$$ref" && !IsValueConstraint(key) && !definitions) ||
               (choice && !(key is "oneOf" or "type" or "definitions" or "$$defs")) {
                Error(errors, here, "keyword cannot be combined with this reference or choice")
                continue
            }
            if (key is "properties" or "required" or "additionalProperties") && Text(node, "type") != "object" {
                Error(errors, here, "'$key' requires type: 'object'", "SG027")
            }
            if choice && key == "type" && Text(node, "type") != "object" {
                Error(errors, here, "discriminated unions admit objects only")
            }
            switch key {
                case "properties" or "definitions" or "$$defs" {
                    for member in value.EnumerateObject() {
                        Walk(member.Value, "$here/${SchemaRules.Escape(member.Name)}", false, sites, errors)
                    }
                }
                case "events" {
                    if path != "session-events.schema.json#" || value.ValueKind != JsonValueKind.Object {
                        Error(errors, here, "expected the session event payload map")
                    } else {
                        for member in value.EnumerateObject() {
                            Walk(member.Value, "$here/${SchemaRules.Escape(member.Name)}", false, sites, errors)
                        }
                    }
                }
                case "anyOf" {
                    if objectAlternatives {
                        Walk(value[0], "$here/0", false, sites, errors, arm: true)
                        Walk(value[1], "$here/1", false, sites, errors, arm: true)
                    } else if NullableReferenceArm(value) == nil {
                        Error(errors, here, "expected one reference and one null arm")
                    } else {
                        Walk(value[0], "$here/0", false, sites, errors, arm: true)
                        Walk(value[1], "$here/1", false, sites, errors, arm: true)
                    }
                }
                case "allOf" or "oneOf" {
                    var i = 0
                    for child in value.EnumerateArray() {
                        Walk(child, "$here/$i", false, sites, errors, compositionMember: key == "allOf", arm: key == "oneOf")
                        i++
                    }
                }
                case "items" or "additionalProperties" or "contains" or "propertyNames" {
                    if !SchemaRules.IsBoolean(value) || key != "additionalProperties" {
                        Walk(value, here, false, sites, errors)
                    }
                }
                case "type" or "$$ref" or "required" or "const" or "enum" or "x-extensible-enum" { }
                default {
                    if !IsValueConstraint(key) {
                        Error(errors, here, "unsupported keyword '$key'; use x-raw-json: true on the enclosing member")
                    }
                }
            }
        }
        if !document && type.ValueKind == JsonValueKind.Undefined && !nullableRef && !choice && !composed && !refValue &&
           constValue.ValueKind == JsonValueKind.Undefined && values.ValueKind == JsonValueKind.Undefined {
            Error(errors, path, "no supported type; use x-raw-json: true for an opaque member")
        }
    }

    private func PrimitiveNullable(type JsonElement) bool {
        if type.GetArrayLength() != 2 {
            return false
        }
        let first = type[0].GetString()
        let second = type[1].GetString()
        let primitive = if first == "null" { second } else { first }
        return (first == "null" || second == "null") && (primitive is "string" or "boolean" or "integer" or "number")
    }

    private func ReferenceCycle(references ApiReferences, node JsonElement) bool {
        let seen = HashSet[JsonElement]()
        var current = node
        while !IsRawJson(current) {
            if !seen.Add(current) {
                return true
            }
            if let arm = NullableReferenceArm(Field(current, "anyOf")) {
                current = arm
            } else if let next = references.Resolve(current, Field(current, "$$ref")) {
                current = next
            } else {
                break
            }
        }
        return false
    }

    private func CheckComposition(references ApiReferences, node JsonElement, path string, errors List[string], eventVariant bool) {
        let parts = Field(node, "allOf")
        let hasOwn = Field(node, "properties").ValueKind == JsonValueKind.Object
        let baseIndex = if !hasOwn && parts.GetArrayLength() == 2 && RefArm(parts[1]) { 1 } else { 0 }
        let ownIndex = 1 - baseIndex
        let own = if hasOwn { node } else if parts.GetArrayLength() == 2 { parts[ownIndex] } else { default(JsonElement) }
        if !IsDefinition(path) || parts.GetArrayLength() != (if hasOwn { 1 } else { 2 }) ||
           !RefArm(parts[baseIndex]) || Text(own, "type") != "object" || Field(own, "properties").ValueKind != JsonValueKind.Object ||
           (Field(node, "type").ValueKind != JsonValueKind.Undefined && Text(node, "type") != "object") ||
           (!hasOwn && Field(own, "allOf").ValueKind != JsonValueKind.Undefined) {
            Error(errors, "$path/allOf", "composition requires a definition with one base reference and one own object property map")
            return
        }
        let fields = HashSet[string](StringComparer.Ordinal)
        let required = HashSet[string](StringComparer.Ordinal)
        let literals = Dictionary[string, string?](StringComparer.Ordinal)
        let baseArm = parts[baseIndex]
        if let baseNode = references.Resolve(baseArm, Field(baseArm, "$$ref")) {
            if baseNode.ValueKind != JsonValueKind.Object || !IsDefinition(references.PathOf(baseNode)) ||
               !CollectObject(references, baseNode, fields, required, literals, HashSet[JsonElement]()) {
                Error(errors, "$path/allOf/$baseIndex/$$ref", "base must be a non-opaque object definition without ambiguous properties")
                return
            }
        } else {
            return
        }
        if eventVariant { return } // The dispatch profile checks its protocol refinements and shared fields.
        for field in Field(own, "properties").EnumerateObject() {
            if fields.Contains(field.Name) {
                let suffix = if hasOwn { "" } else { "/allOf/$ownIndex" }
                Error(errors, "$path$suffix/properties/${SchemaRules.Escape(field.Name)}", "property also declared by the base")
            }
        }
    }

    private func CheckComposedExtras(references ApiReferences, node JsonElement, errors List[string]) {
        let parts = Field(node, "allOf")
        let baseArm = parts.EnumerateArray().First(part -> RefArm(part))
        let baseNode = ResolveSchema(references, baseArm)
        let own = if parts.GetArrayLength() == 1 { node } else { parts[if baseArm.Equals(parts[0]) { 1 } else { 0 }] }
        let inherited = EventSites(references, baseNode, nil, opaqueRaw: true, requireReferences: false)
            .Select(site -> Field(site.Item1, "additionalProperties"))
            .Where(extra -> extra.ValueKind is JsonValueKind.Object or JsonValueKind.False).ToList()
        for site in if own.Equals(node) { []JsonElement{node} } else { []JsonElement{own, node} } {
            let extra = Field(site, "additionalProperties")
            if !(extra.ValueKind is JsonValueKind.Object or JsonValueKind.False) { continue }
            if inherited.Count > 0 && (TypedExtra(references, extra) || inherited.Any(previous -> TypedExtra(references, previous))) {
                Error(errors, "${references.PathOf(site)}/additionalProperties",
                    "composition cannot combine typed additionalProperties with another value restriction")
            }
            inherited.Add(extra)
        }
    }

    private func TypedExtra(references ApiReferences, extra JsonElement) bool ->
        extra.ValueKind == JsonValueKind.Object && !IsRawJson(ResolveSchema(references, extra))

    private func IsDefinition(path string) bool {
        let tokens = path.Split('/')
        return tokens.Length >= 3 && (tokens[tokens.Length - 2] is "definitions" or "$$defs")
    }

    private func CollectObject(references ApiReferences, node JsonElement, fields HashSet[string],
                               required HashSet[string], literals Dictionary[string, string?], seen HashSet[JsonElement],
                               eventVariant bool = false) bool {
        if !seen.Add(node) || IsRawJson(node) || Field(node, "oneOf").ValueKind != JsonValueKind.Undefined ||
           (Field(node, "anyOf").ValueKind != JsonValueKind.Undefined && !IsOpenObjectAlternatives(node)) {
            return false
        }
        let parts = Field(node, "allOf")
        if parts.ValueKind == JsonValueKind.Array {
            for part in parts.EnumerateArray() {
                if !CollectObject(references, part, fields, required, literals, seen, eventVariant) {
                    return false
                }
            }
        } else if Field(node, "$$ref").ValueKind == JsonValueKind.String {
            if let target = references.Resolve(node, Field(node, "$$ref")) {
                return CollectObject(references, target, fields, required, literals, seen, eventVariant)
            }
            return false
        } else if Text(node, "type") != "object" {
            return false
        }
        let properties = Field(node, "properties")
        if properties.ValueKind == JsonValueKind.Object {
            for member in properties.EnumerateObject() {
                if !fields.Add(member.Name) && !eventVariant {
                    return false
                }
                let value = Field(member.Value, "const")
                let values = Field(member.Value, "enum")
                if !IsRawJson(member.Value) && value.ValueKind == JsonValueKind.String {
                    if !literals.TryAdd(member.Name, value.GetString()) { return false }
                } else if !IsRawJson(member.Value) && values.ValueKind == JsonValueKind.Array &&
                          values.GetArrayLength() == 1 && values[0].ValueKind == JsonValueKind.String {
                    if !literals.TryAdd(member.Name, values[0].GetString()) { return false }
                }
            }
        }
        let names = Field(node, "required")
        if names.ValueKind == JsonValueKind.Array {
            for name in names.EnumerateArray() {
                let _ = required.Add(name.GetString()!!)
            }
        }
        return true
    }

    private func CheckUnion(references ApiReferences, node JsonElement, path string, errors List[string], envelope JsonElement) {
        let eventUnion = path is "session-events.schema.json#" or
            "session-events.schema.json#/definitions/SessionEvent" or "session-events.schema.json#/$$defs/SessionEvent" or
            "session-events.schema.json#/definitions/SessionEventEnvelope" or "session-events.schema.json#/$$defs/SessionEventEnvelope"
        let discriminator = if eventUnion || Text(node, "x-discriminator") == "type" { "type" } else { "kind" }
        let seen = HashSet[string](StringComparer.Ordinal)
        var i = 0
        for arm in Field(node, "oneOf").EnumerateArray() {
            let here = "$path/oneOf/$i"
            i++
            if !RefArm(arm) {
                Error(errors, here, "union arms must be references to object definitions")
                continue
            }
            let fields = HashSet[string](StringComparer.Ordinal)
            let required = HashSet[string](StringComparer.Ordinal)
            let literals = Dictionary[string, string?](StringComparer.Ordinal)
            if let target = references.Resolve(arm, Field(arm, "$$ref")) {
                if target.ValueKind != JsonValueKind.Object {
                    Error(errors, here, "union arms must reference object definitions")
                    continue
                }
                if eventUnion && EventVariantProperties(references, target, envelope).ValueKind == JsonValueKind.Undefined {
                    Error(errors, references.PathOf(target), "event dispatch variant must compose SessionEventEnvelope through its single allOf base reference")
                    continue
                }
                let valid = IsDefinition(references.PathOf(target)) &&
                    Field(target, "$$ref").ValueKind == JsonValueKind.Undefined &&
                    CollectObject(references, target, fields, required, literals, HashSet[JsonElement](), eventUnion)
                let effectiveRequired = if valid && eventUnion {
                    ObjectShape(references, target, unconditionalOnly: true, opaqueRaw: true).Required
                } else { required }
                if !valid ||
                   !effectiveRequired.Contains(discriminator) || !literals.TryGetValue(discriminator, out let tag) || string.IsNullOrEmpty(tag) {
                    Error(errors, here, "variant must declare one required '$discriminator' string literal in its object shape")
                } else if !seen.Add(tag) {
                    Error(errors, here, "duplicate '$discriminator' discriminator '$tag'")
                }
            }
        }
    }

    private func Error(errors List[string], path string, message string, code string = "SG028") {
        errors.Add("$code $path: $message.")
    }

    internal func IsValueConstraint(key string) bool ->
        key is "minimum" or "maximum" or "exclusiveMinimum" or "exclusiveMaximum" or "multipleOf" or
        "minLength" or "maxLength" or "pattern" or "format" or "minItems" or "maxItems" or "uniqueItems" or
        "minContains" or "maxContains" or "minProperties" or "maxProperties" or "dependentRequired"

    internal func IsAnnotation(key string) bool ->
        key is "$$comment" or "title" or "description" or "examples" or "example" or "default" or "deprecated" or
        "readOnly" or "writeOnly" or "contentEncoding" or "contentMediaType" or "visibility" or "stability" or
        "x-secret" or "x-stability" or "x-feature" or "x-deprecated-since" or "x-replaced-by" or "x-type" or "x-money" or "money"

    internal func IsDeprecationDate(value JsonElement) bool ->
        value.ValueKind == JsonValueKind.String &&
        DateOnly.TryParseExact(value.GetString(), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _)

    internal func AssertionShape(node JsonElement, includeRaw bool = false) JsonElement {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream)
        WriteAssertions(writer, node, includeRaw)
        writer.Flush()
        return JsonElement.Parse(stream.ToArray())
    }

    private func WriteAssertions(writer Utf8JsonWriter, node JsonElement, includeRaw bool) {
        writer.WriteStartObject()
        for field in node.EnumerateObject() {
            if (IsAnnotation(field.Name) && field.Name is not "x-type" and not "x-money" and not "money") ||
               (!includeRaw && field.Name == "x-raw-json") {
                continue
            }
            writer.WritePropertyName(field.Name)
            if field.Name == "properties" && field.Value.ValueKind == JsonValueKind.Object {
                writer.WriteStartObject()
                for member in field.Value.EnumerateObject() {
                    WriteAssertionMember(writer, member, includeRaw)
                }
                writer.WriteEndObject()
            } else if (field.Name is "propertyNames" or "not" or "if" or "then" or "else") &&
                      field.Value.ValueKind == JsonValueKind.Object {
                WriteAssertions(writer, field.Value, includeRaw)
            } else if includeRaw && (field.Name is "allOf" or "anyOf" or "oneOf") && field.Value.ValueKind == JsonValueKind.Array {
                writer.WriteStartArray()
                for child in field.Value.EnumerateArray() {
                    if child.ValueKind == JsonValueKind.Object { WriteAssertions(writer, child, includeRaw) }
                    else { child.WriteTo(writer) }
                }
                writer.WriteEndArray()
            } else if (field.Name is "required" or "enum" or "type") && field.Value.ValueKind == JsonValueKind.Array &&
                      field.Value.EnumerateArray().All(item -> item.ValueKind == JsonValueKind.String) {
                writer.WriteStartArray()
                for value in field.Value.EnumerateArray().Select(item -> item.GetString()!!).Order(StringComparer.Ordinal) {
                    writer.WriteStringValue(value)
                }
                writer.WriteEndArray()
            } else {
                field.Value.WriteTo(writer)
            }
        }
        writer.WriteEndObject()
    }

    private func WriteAssertionMember(writer Utf8JsonWriter, field JsonProperty, includeRaw bool) {
        writer.WritePropertyName(field.Name)
        if field.Value.ValueKind == JsonValueKind.Object {
            WriteAssertions(writer, field.Value, includeRaw)
        } else {
            field.Value.WriteTo(writer)
        }
    }

    internal func AssertionDifference(expected JsonElement, actual JsonElement, path string) string? {
        if JsonElement.DeepEquals(expected, actual) {
            return nil
        }
        if expected.ValueKind == JsonValueKind.Object && actual.ValueKind == JsonValueKind.Object {
            for entry in actual.EnumerateObject() {
                let here = "$path/${SchemaRules.Escape(entry.Name)}"
                if !expected.TryGetProperty(entry.Name, out let value) {
                    return here
                }
                if let mismatch = AssertionDifference(value, entry.Value, here) {
                    return mismatch
                }
            }
            for entry in expected.EnumerateObject() {
                if !actual.TryGetProperty(entry.Name, out _) {
                    return "$path/${SchemaRules.Escape(entry.Name)}"
                }
            }
        }
        return path
    }
}

func IsRawJson(node JsonElement) bool -> Field(node, "x-raw-json").ValueKind == JsonValueKind.True

func ForbiddenRequiredMembers(node JsonElement) List[string]? {
    let rule = Field(node, "not")
    let required = Field(rule, "required")
    if Text(node, "type") != "object" || rule.ValueKind != JsonValueKind.Object ||
       rule.GetPropertyCount() != 1 || required.ValueKind != JsonValueKind.Array ||
       required.GetArrayLength() < 2 { return nil }
    let fields = Field(node, "properties")
    if fields.ValueKind != JsonValueKind.Object { return nil }
    let names = List[string]()
    for member in required.EnumerateArray() {
        if member.ValueKind != JsonValueKind.String { return nil }
        let name = member.GetString()!!
        if !fields.TryGetProperty(name, out _) || names.Contains(name) { return nil }
        names.Add(name)
    }
    return names
}

internal data class StringMemberCondition(Discriminator string, Tag string, Member string)

internal data class EventArrayVersion(Member string, ArrayName string, VersionSchema JsonElement, LegacyArray JsonElement,
                                     AdditionalMember string? = nil) {
    internal prop MarkerSchema JsonElement -> Field(Field(VersionSchema, "properties"), Member)
    internal prop CurrentArray JsonElement -> Field(Field(VersionSchema, "properties"), ArrayName)
}

func VersionedEventArray(node JsonElement) EventArrayVersion? {
    let condition = Field(node, "if")
    let alternatives = Field(condition, "anyOf")
    let twoMarkers = alternatives.ValueKind == JsonValueKind.Array && alternatives.GetArrayLength() == 2 &&
        JsonElement.DeepEquals(alternatives[0], JsonElement.Parse("{\"required\":[\"__galaxyAttachmentShapes\"]}")) &&
        JsonElement.DeepEquals(alternatives[1], JsonElement.Parse("{\"required\":[\"attachmentXmlVersion\"]}"))
    let required = Field(if twoMarkers { alternatives[0] } else { condition }, "required")
    if condition.ValueKind != JsonValueKind.Object || condition.GetPropertyCount() != 1 ||
       required.ValueKind != JsonValueKind.Array || required.GetArrayLength() != 1 ||
       required[0].ValueKind != JsonValueKind.String { return nil }
    let member = required[0].GetString()!!
    if !member.StartsWith("__galaxy", StringComparison.Ordinal) { return nil }

    let versioned = Field(node, "then")
    let versionedRequired = Field(versioned, "required")
    let scopedProperties = Field(versioned, "properties")
    let version = Field(scopedProperties, member)
    if Text(versioned, "type") != "object" || scopedProperties.ValueKind != JsonValueKind.Object ||
       !ExactEventVersion(version) { return nil }
    if twoMarkers {
        let xml = Field(scopedProperties, "attachmentXmlVersion")
        if versioned.GetPropertyCount() != 2 || versionedRequired.ValueKind != JsonValueKind.Undefined ||
           scopedProperties.GetPropertyCount() != 3 || !ExactEventVersion(xml) ||
           Field(xml, "minimum").GetInt32() != 2 { return nil }
    } else if versioned.GetPropertyCount() != 3 || !JsonElement.DeepEquals(required, versionedRequired) ||
              scopedProperties.GetPropertyCount() is not (1 or 2) { return nil }

    let unversioned = Field(node, "else")
    let legacyProperties = Field(unversioned, "properties")
    if Text(unversioned, "type") != "object" || unversioned.GetPropertyCount() != 2 ||
       legacyProperties.ValueKind != JsonValueKind.Object || legacyProperties.GetPropertyCount() != 1 { return nil }
    let legacy = legacyProperties.EnumerateObject().First()
    let array = Field(Field(node, "properties"), legacy.Name)
    if Text(legacy.Value, "type") != "array" || legacy.Value.GetPropertyCount() != 2 ||
       !RefArm(Field(legacy.Value, "items")) || Text(array, "type") != "array" ||
       !RefArm(Field(array, "items")) { return nil }
    if twoMarkers || scopedProperties.GetPropertyCount() == 2 {
        let current = Field(scopedProperties, legacy.Name)
        if Text(current, "type") != "array" || current.GetPropertyCount() != 2 ||
           !RefArm(Field(current, "items")) { return nil }
    }
    return EventArrayVersion(member, legacy.Name, versioned, legacy.Value, if twoMarkers { "attachmentXmlVersion" } else { nil })
}

func ExactEventVersion(schema JsonElement) bool {
    let minimum = Field(schema, "minimum")
    let maximum = Field(schema, "maximum")
    return Text(schema, "type") == "integer" && schema.GetPropertyCount() == 3 &&
        minimum.ValueKind == JsonValueKind.Number && minimum.TryGetInt32(out _) &&
        maximum.ValueKind == JsonValueKind.Number && JsonElement.DeepEquals(minimum, maximum)
}

func ConditionalStringMember(node JsonElement) StringMemberCondition? {
    let fields = Field(node, "properties")
    if Text(node, "type") != "object" || fields.ValueKind != JsonValueKind.Object ||
       Field(node, "else").ValueKind != JsonValueKind.Undefined { return nil }
    let condition = RequiredConditionalProperty(Field(node, "if"))
    let consequence = RequiredConditionalProperty(Field(node, "then"))
    if condition == nil || consequence == nil ||
       !fields.TryGetProperty(condition.Item1, out let discriminator) || Text(discriminator, "type") != "string" ||
       !fields.TryGetProperty(consequence.Item1, out _) || condition.Item1 == consequence.Item1 { return nil }
    let literal = Field(condition.Item2, "const")
    if literal.ValueKind != JsonValueKind.String || Text(consequence.Item2, "type") != "string" { return nil }
    return StringMemberCondition(condition.Item1, literal.GetString()!!, consequence.Item1)
}

func RequiredConditionalProperty(branch JsonElement) Tuple[string, JsonElement]? {
    if branch.ValueKind != JsonValueKind.Object || branch.GetPropertyCount() != 2 { return nil }
    let required = Field(branch, "required")
    let properties = Field(branch, "properties")
    if required.ValueKind != JsonValueKind.Array || required.GetArrayLength() != 1 ||
       required[0].ValueKind != JsonValueKind.String || properties.ValueKind != JsonValueKind.Object ||
       properties.GetPropertyCount() != 1 { return nil }
    let key = required[0].GetString()!!
    if !properties.TryGetProperty(key, out let value) ||
       value.ValueKind != JsonValueKind.Object || value.GetPropertyCount() != 1 { return nil }
    return Tuple.Create(key, value)
}

func RefArm(node JsonElement) bool ->
    node.ValueKind == JsonValueKind.Object && node.GetPropertyCount() == 1 &&
    Field(node, "$$ref").ValueKind == JsonValueKind.String

// Persisted objects may accept a current definition or an inline historical shape.
// Only the common fields outside the alternatives are projected into their DTO.
func IsOpenObjectAlternatives(node JsonElement) bool {
    let branches = Field(node, "anyOf")
    return Text(node, "type") == "object" && Field(node, "additionalProperties").ValueKind == JsonValueKind.True &&
        branches.ValueKind == JsonValueKind.Array && branches.GetArrayLength() == 2 &&
        RefArm(branches[0]) && (Text(branches[1], "type") == "object" || RefArm(branches[1]))
}

func NullArm(node JsonElement) bool ->
    node.ValueKind == JsonValueKind.Object && node.GetPropertyCount() == 1 && Text(node, "type") == "null"

func NullableReferenceArm(branches JsonElement) JsonElement? {
    if branches.ValueKind != JsonValueKind.Array || branches.GetArrayLength() != 2 { return nil }
    if RefArm(branches[0]) && NullArm(branches[1]) { return branches[0] }
    if NullArm(branches[0]) && RefArm(branches[1]) { return branches[1] }
    return nil
}
