package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.IO
import System.Text.Json

// Resolve the declarations once so lint and the SDK union see exactly the same cases.
internal class EventCatalog {
    internal let PublicCases SortedDictionary[string, JsonElement] = SortedDictionary[string, JsonElement](StringComparer.Ordinal)
    internal let AllCases SortedDictionary[string, JsonElement] = SortedDictionary[string, JsonElement](StringComparer.Ordinal)
    private let seen HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let reportedMembers HashSet[JsonElement] = HashSet[JsonElement]()
    private let receipts SortedSet[string] = SortedSet[string](EventProtocolV1.Internal, StringComparer.Ordinal)
    private let pinned SortedSet[string] = SortedSet[string](EventProtocolV1.AlwaysEphemeral, StringComparer.Ordinal)

    internal func IsAlwaysEphemeral(tag string) bool -> pinned.Contains(tag)

    internal func Check(root JsonElement, path string, errors List[string], rules SchemaRules) {
        // Values of the events map are payloads, not envelopes. A payload field named
        // "ephemeral" never establishes a persistence class.
        let events = Field(root, "events")
        if events.ValueKind == JsonValueKind.Object {
            for item in events.EnumerateObject() {
                let here = "$path/events/${item.Name}"
                rules.Check(item.Value, here, nil)
                CheckCase(root, item.Name, item.Value, item.Value, nil, here, errors)
            }
        } else if events.ValueKind != JsonValueKind.Undefined {
            errors.Add("SG025 $path/events: expected an event payload map.")
        }
        let defs = if Field(root, "definitions").ValueKind == JsonValueKind.Object { "definitions" } else { "$$defs" }
        let definitions = Field(root, defs)
        CheckContainer(root, Field(definitions, "SessionEventEnvelope"), "$path/$defs/SessionEventEnvelope", errors)
        CheckContainer(root, Field(definitions, "SessionEvent"), "$path/$defs/SessionEvent", errors)
        CheckContainer(root, root, path, errors)
    }

    private func CheckContainer(root JsonElement, container JsonElement, path string, errors List[string]) {
        CheckBranches(root, container, path, errors)
        CheckNames(ObjectShape(root, container), path, errors)
    }

    private func CheckBranches(root JsonElement, container JsonElement, path string, errors List[string]) {
        let alternatives = Field(container, "oneOf")
        if alternatives.ValueKind != JsonValueKind.Array { return }
        var index = 0
        for branch in alternatives.EnumerateArray() {
            let here = "$path/oneOf/$index"
            index++
            let tag = Discriminator(root, branch, "type")
            let shape = ObjectShape(root, branch)
            if tag == "" || !shape.Fields.TryGetValue("data", out let payload) {
                errors.Add("SG025 $here: session event branches require type.const and data.")
                continue
            }
            CheckNames(shape, here, errors)
            CheckCase(root, tag, branch, payload, ComposedSchema(root, branch), here, errors)
        }
    }

    private func CheckNames(shape ObjectShape, path string, errors List[string]) {
        for name, field in shape.Fields {
            // A root $ref can expose the same declaration again.
            if (name.StartsWith("__galaxy", StringComparison.Ordinal) ||
                name == "galaxyArchive" || name == "galaxyTranscript" || name == "galaxyTrajectory") && reportedMembers.Add(field) {
                errors.Add("SG026 $path/properties/$name: reserved top-level event member.")
            }
        }
    }

    private func CheckCase(root JsonElement, tag string, node JsonElement, payload JsonElement,
                           envelope ComposedSchema?, path string, errors List[string]) {
        if tag == "" || !seen.Add(tag) {
            errors.Add("SG025 $path: empty or duplicate event discriminator '$tag'.")
            return
        }
        AllCases.Add(tag, payload)
        let markers = EventMarkers(root, node)
        if receipts.Contains(tag) && !markers.Internal {
            errors.Add("SG027 $path/visibility: '$tag' requires visibility: 'internal'.")
        } else if markers.Internal {
            let _ = receipts.Add(tag)
            if markers.HasStability || EventProtocolV1.Stable.Contains(tag) {
                errors.Add("SG027 $path/stability: internal '$tag' cannot declare stability or hide a stable public type.")
            }
        } else {
            let expected = if EventProtocolV1.Stable.Contains(tag) { "stable" } else { "experimental" }
            if markers.Stability != expected {
                errors.Add("SG028 $path/stability: '$tag' requires stability: '$expected'.")
            }
            PublicCases.Add(tag, payload)
            if expected == "stable" {
                let data = if envelope != nil && envelope.Fields.TryGetValue("data", out let fragments) {
                    ComposedSchema(root, fragments)
                } else {
                    ComposedSchema(root, payload)
                }
                CheckNarrowings(root, tag, data, path, errors, HashSet[JsonElement]())
            }
        }

        var required = false
        var constant = false
        if let shape = envelope {
            required = shape.Required.Contains("ephemeral")
            if shape.Fields.TryGetValue("ephemeral", out let fragments) {
                let values = ComposedSchema(root, fragments).ClosedEnum
                if values != nil && values.Count == 1 && values.Contains("true") {
                    for fragment in fragments {
                        if EventMarkers(root, fragment).TrueConst { constant = true }
                    }
                }
            }
        }
        if required && constant {
            let _ = pinned.Add(tag)
        } else if required || constant || pinned.Contains(tag) {
            errors.Add("SG029 $path/properties/ephemeral: '$tag' requires ephemeral with const: true.")
        }
    }

    private func CheckNarrowings(root JsonElement, tag string, data ComposedSchema, path string,
                                errors List[string], visited HashSet[JsonElement]) {
        if EventProtocolV1.Narrowings.TryGetValue(tag, out let fields) {
            CheckFields(root, tag, data, fields, path, errors)
        }
        if tag == "user.message" {
            for name in data.Fields.Keys {
                if name.StartsWith("__galaxy", StringComparison.Ordinal) {
                    errors.Add("SG026 $path/properties/data/properties/$name: private user.message member.")
                }
            }
            if data.Fields.TryGetValue("attachments", out let attachments) {
                let items = ComposedSchema(root, attachments).HomogeneousItems
                if items.Count > 0 {
                    CheckVariants(root, tag, ComposedSchema(root, items), "$path/attachments/items", errors)
                }
            }
        } else if tag == "permission.requested" && data.Fields.TryGetValue("permissionRequest", out let request) {
            CheckVariants(root, tag, ComposedSchema(root, request), "$path/permissionRequest", errors)
        }
        for union in data.Unions {
            for branch in union.Item2 {
                if visited.Add(branch) {
                    CheckNarrowings(root, tag, ComposedSchema(root, branch), path, errors, visited)
                }
            }
        }
    }

    private func CheckFields(root JsonElement, tag string, shape ComposedSchema, names []string, path string, errors List[string]) {
        for name in names {
            if shape.Fields.TryGetValue(name, out let fragments) && ComposedSchema(root, fragments).ExplicitXStability != "experimental" {
                errors.Add("SG030 $path/$name/x-stability: '$tag' field requires x-stability: 'experimental'.")
            }
        }
    }

    private func CheckVariants(root JsonElement, tag string, shape ComposedSchema, path string, errors List[string]) {
        for union in shape.Unions {
            for branch in union.Item2 {
                if tag == "user.message" {
                    let variant = Discriminator(root, branch, "type")
                    if EventProtocolV1.ExperimentalAttachment(variant) && ComposedSchema(root, branch).ExplicitXStability != "experimental" {
                        errors.Add("SG030 $path/$variant/x-stability: attachment requires x-stability: 'experimental'.")
                    }
                } else {
                    let kind = Discriminator(root, branch, "kind")
                    if EventProtocolV1.PermissionFields.TryGetValue(kind, out let fields) {
                        CheckFields(root, tag, ComposedSchema(root, branch), fields, "$path/$kind", errors)
                    }
                }
            }
        }
    }

    internal func PersistenceSource() string {
        let source = Source()
        source.Line("import System")
        source.Line("import System.Collections.Generic\n")
        source.Line("public shared class SessionEventPersistence {")
        EmitSet(source, "AlwaysEphemeral", pinned)
        EmitSet(source, "Internal", receipts)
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

// Read only the current schema's annotations, never a nested payload's.
internal class EventMarkers {
    internal var Internal bool = false
    internal var HasStability bool = false
    internal var Stability string = ""
    internal var TrueConst bool = false
    private let refs HashSet[string] = HashSet[string](StringComparer.Ordinal)

    internal init(root JsonElement, node JsonElement) {
        Collect(root, node)
    }

    private func Collect(root JsonElement, node JsonElement) {
        if node.ValueKind != JsonValueKind.Object { return }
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
        TrueConst = TrueConst || Field(node, "const").ValueKind == JsonValueKind.True
        let pointer = Text(node, "$$ref")
        if pointer != "" && refs.Add(pointer) { Collect(root, Target(root, pointer)) }
        let allOf = Field(node, "allOf")
        if allOf.ValueKind == JsonValueKind.Array {
            for part in allOf.EnumerateArray() { Collect(root, part) }
        }
    }
}
