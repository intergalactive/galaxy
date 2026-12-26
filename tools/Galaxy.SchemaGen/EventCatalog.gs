package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json

func SpecialEventDefinition(root JsonElement, name string) (JsonElement, string, bool) {
    let legacy = Field(Field(root, "definitions"), name)
    let current = Field(Field(root, "$$defs"), name)
    if legacy.ValueKind != JsonValueKind.Undefined {
        return (legacy, "/definitions/$name", current.ValueKind != JsonValueKind.Undefined)
    }
    return (current, "/$$defs/$name", false)
}

func EventEnvelopeDefaults() JsonElement -> JsonElement.Parse(
    "{\"id\":{\"type\":\"string\"},\"timestamp\":{\"type\":\"string\"}," +
    "\"parentId\":{\"type\":[\"string\",\"null\"]},\"type\":{\"type\":\"string\"},\"data\":{\"x-raw-json\":true}," +
    "\"ephemeral\":{\"type\":\"boolean\"},\"agentId\":{\"type\":\"string\"}}")

func HasEventDispatch(root JsonElement, dispatch JsonElement, envelope JsonElement) bool ->
    []JsonElement{root, dispatch, envelope}.Any(container ->
        !IsRawJson(container) && Field(container, "oneOf").ValueKind == JsonValueKind.Array)

func EventVariantProperties(references ApiReferences, variant JsonElement, envelope JsonElement) JsonElement {
    if IsRawJson(variant) { return default(JsonElement) }
    let parts = Field(variant, "allOf")
    if parts.ValueKind != JsonValueKind.Array || envelope.ValueKind == JsonValueKind.Undefined {
        return default(JsonElement)
    }
    let outer = Field(variant, "properties").ValueKind == JsonValueKind.Object
    let count = parts.GetArrayLength()
    if count != (if outer { 1 } else { 2 }) { return default(JsonElement) }
    for i in Enumerable.Range(0, count) {
        let part = parts[i]
        if part.ValueKind == JsonValueKind.Object && part.GetPropertyCount() == 1 &&
           references.Resolve(part, Field(part, "$$ref"))?.Equals(envelope) == true {
            return if outer { variant } else { parts[1 - i] }
        }
    }
    return default(JsonElement)
}

func EventVariantPreservesExtras(references ApiReferences, variant JsonElement, envelope JsonElement) bool {
    let own = EventVariantProperties(references, variant, envelope)
    return (Field(variant, "additionalProperties").ValueKind is JsonValueKind.True or JsonValueKind.Object) ||
           (Field(own, "additionalProperties").ValueKind is JsonValueKind.True or JsonValueKind.Object)
}

func IsPrivateEventMember(name string) bool ->
    name.StartsWith("__galaxy", StringComparison.Ordinal) ||
    name is "galaxyArchive" or "galaxyTranscript" or "galaxyTrajectory"

func EventTag(references ApiReferences, container JsonElement, branch JsonElement, name string) StringLiteralResolution {
    let anchor = references.UpdateDynamicAnchor(container, nil)
    if HasDiscriminatorMapConstraint(references, container, nil, name, skipChoice: true) ||
       HasDiscriminatorMapConstraint(references, branch, anchor, name) {
        return StringLiteralResolution(StringLiteralState.Unsupported, nil)
    }
    return ResolveDiscriminator(references, ProtocolEventShape(references, container, unconditionalOnly: true),
        ProtocolEventShape(references, branch, anchor, unconditionalOnly: true), name)
}

func ProtocolEventShape(references ApiReferences, schema JsonElement, anchor JsonElement? = nil,
                        unconditionalOnly bool = false) ObjectShape ->
    ObjectShape(references, schema, anchor, unconditionalOnly: unconditionalOnly, protocolAssertions: true)

// Resolve the declarations once so lint and the SDK union see exactly the same cases.
internal data class PublicEventCase(Payload JsonElement, Anchor JsonElement?, Envelope JsonElement,
                                    Declarations List[(JsonElement, JsonElement, JsonElement?)]? = nil)

internal class EventCatalog {
    internal let PublicCases SortedDictionary[string, PublicEventCase] = SortedDictionary[string, PublicEventCase](StringComparer.Ordinal)
    internal let AllCases SortedDictionary[string, PublicEventCase] = SortedDictionary[string, PublicEventCase](StringComparer.Ordinal)
    internal let VariantDefinitions HashSet[JsonElement] = HashSet[JsonElement]()
    private let seen HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let reportedMembers HashSet[JsonElement] = HashSet[JsonElement]()
    private let receipts SortedSet[string] = SortedSet[string](EventProtocolV1.Internal, StringComparer.Ordinal)
    private let pinned SortedSet[string] = SortedSet[string](EventProtocolV1.AlwaysEphemeral, StringComparer.Ordinal)

    internal func IsAlwaysEphemeral(tag string) bool -> pinned.Contains(tag)

    internal func Check(root JsonElement, path string, errors List[string], references ApiReferences) {
        // Values of the events map are payloads, not envelopes. A payload field named
        // "ephemeral" never establishes a persistence class.
        let events = Field(root, "events")
        if events.ValueKind == JsonValueKind.Object {
            for item in events.EnumerateObject() {
                let here = "$path/events/${SchemaRules.Escape(item.Name)}"
                CheckCase(references, item.Name, item.Value,
                    PublicEventCase(item.Value, nil, default(JsonElement)), nil, here, errors)
            }
        } else if events.ValueKind != JsonValueKind.Undefined {
            errors.Add("SG031 $path/events: expected an event payload map.")
        }
        let (envelope, _, _) = SpecialEventDefinition(root, "SessionEventEnvelope")
        for name in []string{"SessionEvent", "SessionEventEnvelope"} {
            let (container, location, duplicate) = SpecialEventDefinition(root, name)
            if duplicate {
                errors.Add("SG024: Duplicate generated type '$name'.")
                continue
            }
            CheckContainer(references, container, envelope, "$path$location", errors)
        }
        let (writer, writerLocation, _) = SpecialEventDefinition(root, "SessionEventWriterEnvelope")
        CheckNames(ProtocolEventShape(references, writer), "$path$writerLocation", errors)
        CheckContainer(references, root, envelope, path, errors)
    }

    private func CheckContainer(references ApiReferences, container JsonElement, envelope JsonElement, path string, errors List[string]) {
        CheckBranches(references, container, envelope, path, errors)
        CheckNames(ProtocolEventShape(references, container), path, errors)
    }

    private func CheckBranches(references ApiReferences, container JsonElement, envelope JsonElement, path string, errors List[string]) {
        if IsRawJson(container) { return }
        let alternatives = Field(container, "oneOf")
        if alternatives.ValueKind != JsonValueKind.Array { return }
        var index = 0
        for branch in alternatives.EnumerateArray() {
            let here = "$path/oneOf/$index"
            index++
            let tag = EventTag(references, container, branch, "type").Value
            let anchor = references.UpdateDynamicAnchor(container, nil)
            let shape = ProtocolEventShape(references, container, unconditionalOnly: true)
            shape.Include(branch, anchor)
            let branchShape = ProtocolEventShape(references, branch, anchor)
            let payloadShape = if shape.Fields.ContainsKey("data") { shape } else { branchShape }
            if tag == nil || tag == "" || !payloadShape.Fields.TryGetValue("data", out let payload) {
                errors.Add("SG031 $here: session event branches require an unambiguous type discriminator and data.")
                continue
            }
            CheckNames(shape, here, errors)
            CheckNames(branchShape, here, errors)
            let declaration = ResolveSchema(references, branch, anchor)
            if branch.GetPropertyCount() == 1 && Text(branch, "$$ref") != "" {
                if let target = TryTarget(references, branch, "$$ref", anchor) { let _ = VariantDefinitions.Add(target) }
            }
            let own = EventVariantProperties(references, declaration, envelope)
            let ownPayload = Field(Field(own, "properties"), "data")
            let declarations = payloadShape.Declarations.GetValueOrDefault("data")
            let found = if ownPayload.ValueKind != JsonValueKind.Undefined {
                let declarationAnchor = references.UpdateDynamicAnchor(declaration, anchor)
                PublicEventCase(ownPayload, references.UpdateDynamicAnchor(own, declarationAnchor), branch, declarations)
            } else {
                PublicEventCase(payload, payloadShape.Anchors.GetValueOrDefault("data"), branch, declarations)
            }
            CheckCase(references, tag, branch, found, shape, here, errors)
        }
    }

    private func CheckNames(shape ObjectShape, path string, errors List[string]) {
        for name, field in shape.Fields {
            // A root $ref can expose the same declaration again.
            if IsPrivateEventMember(name) && reportedMembers.Add(field) {
                errors.Add("SG032 $path/properties/$name: reserved top-level event member.")
            }
        }
    }

    private func CheckCase(references ApiReferences, tag string, node JsonElement, found PublicEventCase,
                           envelope ObjectShape?, path string, errors List[string]) {
        if tag == "" || !seen.Add(tag) {
            errors.Add("SG031 $path: empty or duplicate event discriminator '$tag'.")
            return
        }
        let markers = EventMarkers(references, node)
        AllCases.Add(tag, found)
        if receipts.Contains(tag) && !markers.Internal {
            errors.Add("SG033 $path/visibility: '$tag' requires visibility: 'internal'.")
        } else if markers.Internal {
            let _ = receipts.Add(tag)
            if markers.HasStability || EventProtocolV1.Stable.Contains(tag) {
                errors.Add("SG033 $path/stability: internal '$tag' cannot declare stability or hide a stable public type.")
            }
        } else {
            let expected = if EventProtocolV1.Stable.Contains(tag) { "stable" } else { "experimental" }
            if markers.Stability != expected {
                errors.Add("SG034 $path/stability: '$tag' requires stability: '$expected'.")
            }
            PublicCases.Add(tag, found)
            if expected == "stable" {
                if envelope != nil && envelope.Declarations.TryGetValue("data", out let fragments) {
                    for (data, _, anchor) in fragments {
                        CheckNarrowings(references, tag, data, anchor, path, errors, HashSet[(JsonElement, JsonElement?)]())
                    }
                } else {
                    CheckNarrowings(references, tag, found.Payload, found.Anchor, path, errors, HashSet[(JsonElement, JsonElement?)]())
                }
            }
        }

        let (required, constant) = if envelope != nil { Pin(references, envelope) } else { (false, false) }
        if required && constant {
            let _ = pinned.Add(tag)
        } else if required || constant || pinned.Contains(tag) {
            errors.Add("SG029 $path/properties/ephemeral: '$tag' requires ephemeral with const: true.")
        }
    }

    private func Pin(references ApiReferences, shape ObjectShape) (bool, bool) {
        let required = shape.Required.Contains("ephemeral")
        if !shape.Declarations.TryGetValue("ephemeral", out let fragments) {
            return (required, false)
        }
        var trueConst = false
        for (schema, _, anchor) in fragments {
            if (DeclaredTypes.ForWire(references, schema, anchor) & DeclaredTypes.Boolean) == 0 {
                return (required, false)
            }
            for (node, _) in EventSites(references, schema, anchor) {
                let literal = Field(node, "const")
                let choices = Field(node, "enum")
                if (literal.ValueKind != JsonValueKind.Undefined && literal.ValueKind != JsonValueKind.True) ||
                   (choices.ValueKind == JsonValueKind.Array && !choices.EnumerateArray().Any(item -> item.ValueKind == JsonValueKind.True)) {
                    return (required, false)
                }
                trueConst = trueConst || literal.ValueKind == JsonValueKind.True
            }
        }
        return (required, trueConst)
    }

    private func CheckNarrowings(references ApiReferences, tag string, node JsonElement, anchor JsonElement?, path string,
                                errors List[string], visited HashSet[(JsonElement, JsonElement?)]) {
        if !visited.Add((node, anchor)) { return }
        let data = ProtocolEventShape(references, node, anchor, unconditionalOnly: true)
        if EventProtocolV1.Narrowings.TryGetValue(tag, out let fields) {
            CheckFields(references, tag, data, fields, path, errors)
        }
        if tag == "user.message" {
            let version = VersionedEventArray(node)
            for name in data.Fields.Keys {
                if name.StartsWith("__galaxy", StringComparison.Ordinal) &&
                   !(name == "__galaxyAttachmentShapes" && version?.Member == name &&
                     Text(Field(Field(node, "properties"), name), "type") == "integer" && !data.Required.Contains(name)) {
                    errors.Add("SG032 $path/properties/data/properties/$name: private user.message member.")
                }
            }
            if data.Declarations.TryGetValue("attachments", out let attachments) {
                for (value, _, binding) in attachments {
                    for (site, scoped) in EventSites(references, value, binding) {
                        CheckVariants(references, tag, Field(site, "items"), scoped, "$path/attachments/items", errors)
                    }
                }
            }
        } else if tag == "permission.requested" && data.Declarations.TryGetValue("permissionRequest", out let requests) {
            for (request, _, binding) in requests {
                CheckVariants(references, tag, request, binding, "$path/permissionRequest", errors)
            }
        }
        for (site, binding) in EventSites(references, node, anchor) {
            for keyword in []string{"oneOf", "anyOf"} {
                let alternatives = Field(site, keyword)
                if alternatives.ValueKind == JsonValueKind.Array {
                    for branch in alternatives.EnumerateArray() {
                        CheckNarrowings(references, tag, branch, binding, path, errors, visited)
                    }
                }
            }
        }
    }

    private func CheckFields(references ApiReferences, tag string, shape ObjectShape, names []string, path string, errors List[string]) {
        for name in names {
            if shape.Declarations.TryGetValue(name, out let fragments) &&
               !ExperimentalMarker(references, fragments.Select(fragment -> (fragment.Item1, fragment.Item3))) {
                errors.Add("SG030 $path/$name/x-stability: '$tag' field requires x-stability: 'experimental'.")
            }
        }
    }

    private func ExperimentalMarker(references ApiReferences, fragments IEnumerable[(JsonElement, JsonElement?)]) bool {
        let markers = fragments.SelectMany(fragment -> EventSites(references, fragment.Item1, fragment.Item2))
            .Select(site -> Text(site.Item1, "x-stability")).Where(marker -> marker != "").ToArray()
        return markers.Length > 0 && markers.All(marker -> marker == "experimental")
    }

    private func CheckVariants(references ApiReferences, tag string, node JsonElement, anchor JsonElement?, path string, errors List[string]) {
        CheckVariant(references, tag, node, anchor, path, errors, List[(JsonElement, JsonElement?)](),
            HashSet[(JsonElement, JsonElement?)]())
    }

    private func CheckVariant(references ApiReferences, tag string, node JsonElement, anchor JsonElement?, path string,
                              errors List[string], ancestors List[(JsonElement, JsonElement?)],
                              active HashSet[(JsonElement, JsonElement?)]) {
        if !active.Add((node, anchor)) { return }
        ancestors.Add((node, anchor))
        var hasVariants = false
        for (site, binding) in EventSites(references, node, anchor) {
            for keyword in []string{"oneOf", "anyOf"} {
                let branches = Field(site, keyword)
                if branches.ValueKind != JsonValueKind.Array { continue }
                for branch in branches.EnumerateArray() {
                    hasVariants = true
                    CheckVariant(references, tag, branch, binding, path, errors, ancestors, active)
                }
            }
        }
        if !hasVariants {
            let shape = ProtocolEventShape(references, default(JsonElement), unconditionalOnly: true)
            for (schema, binding) in ancestors {
                shape.Include(schema, binding)
            }
            let name = if tag == "user.message" { "type" } else { "kind" }
            let value = IntersectProtocolStringLiterals(references, DiscriminatorSites(name, shape)).Value ?? ""
            if tag == "user.message" {
                if EventProtocolV1.ExperimentalAttachment(value) && !ExperimentalMarker(references, ancestors) {
                    errors.Add("SG030 $path/$value/x-stability: attachment requires x-stability: 'experimental'.")
                }
            } else if EventProtocolV1.PermissionFields.TryGetValue(value, out let fields) {
                CheckFields(references, tag, shape, fields, "$path/$value", errors)
            }
        }
        ancestors.RemoveAt(ancestors.Count - 1)
        let _ = active.Remove((node, anchor))
    }

    internal func PersistenceSource() string {
        let source = Source()
        source.Line("import System")
        source.Line("import System.Collections.Generic\n")
        source.Line("public shared class SessionEventPersistence {")
        EmitSet(source, "AlwaysEphemeral", pinned)
        EmitSet(source, "Internal", receipts)
        source.Line("    internal func GetInternalTags() []string -> System.Linq.Enumerable.ToArray(InternalTypes)")
        let catalog = SortedSet[string](AllCases.Keys, StringComparer.Ordinal)
        catalog.UnionWith(EventProtocolV1.Stable)
        catalog.UnionWith(pinned)
        // The externalizer emits this public tag when it expands an internal reference.
        let _ = catalog.Add("skill.invoked")
        source.Line("    internal func GetCatalogTags() []string -> []string{")
        for tag in catalog {
            source.Line("        ${Quote(tag)},")
        }
        source.Line("    }")
        source.Line("}")
        return source.Finish()
    }

    private func EmitSet(source Source, name string, values SortedSet[string]) {
        source.Line("    private let ${name}Types HashSet[string] = HashSet[string](StringComparer.Ordinal) {")
        for value in values {
            source.Line("        ${Quote(value)},")
        }
        source.Line("    }")
        source.Line("    public func Is$name(tag string) bool -> ${name}Types.Contains(tag)")
    }
}

func EventSites(references ApiReferences, node JsonElement, anchor JsonElement?, opaqueRaw bool = false,
                requireReferences bool = true) List[(JsonElement, JsonElement?)] {
    let sites = List[(JsonElement, JsonElement?)]()
    let seen = HashSet[(JsonElement, JsonElement?)]()
    let pending = Stack[(JsonElement, JsonElement?)]()
    pending.Push((node, anchor))
    while pending.TryPop(out let entry) {
        let (site, inherited) = entry
        if site.ValueKind != JsonValueKind.Object { continue }
        let binding = references.UpdateDynamicAnchor(site, inherited)
        if !seen.Add((site, binding)) { continue }
        sites.Add((site, binding))
        if opaqueRaw && IsRawJson(site) { continue }
        for keyword in []string{"$$ref", "$$recursiveRef"} {
            if Field(site, keyword).ValueKind != JsonValueKind.String { continue }
            let resolved = if !requireReferences { TryTarget(references, site, keyword, binding) }
                           else if opaqueRaw { Target(references, site, keyword, binding) }
                           else { AssertionTarget(references, site, keyword, binding) }
            if let target = resolved {
                pending.Push((target, binding))
            }
        }
        let allOf = Field(site, "allOf")
        if allOf.ValueKind == JsonValueKind.Array {
            for part in allOf.EnumerateArray() { pending.Push((part, binding)) }
        }
    }
    return sites
}

// Read only the current schema's annotations, never a nested payload's.
internal class EventMarkers {
    internal var Internal bool = false
    internal var HasStability bool = false
    internal var Stability string = ""
    internal init(references ApiReferences, schema JsonElement) {
        for (node, _) in EventSites(references, schema, nil, opaqueRaw: true) {
            if node.TryGetProperty("visibility", out _) {
                let visibility = Text(node, "visibility")
                if visibility != "internal" && visibility != "public" {
                    throw InvalidDataException("Expected public or internal event visibility.")
                }
                Internal = Internal || visibility == "internal"
            }
            if node.TryGetProperty("stability", out _) {
                if HasStability && Stability != Text(node, "stability") {
                    throw InvalidDataException("Conflicting event stability markers.")
                }
                HasStability = true
                Stability = Text(node, "stability")
            }
        }
    }
}
