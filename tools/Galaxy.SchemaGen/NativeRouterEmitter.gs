package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Text.Json

internal class NativeRouterEmitter {
    private let references ApiReferences
    private let reach AdmissionReach
    internal init(references ApiReferences) {
        this.references = references
        this.reach = AdmissionReach(references)
    }

    internal func Emit(methods []RpcLeaf) string {
        using let stream = typeof(NativeRouterEmitter).Assembly.GetManifestResourceStream("NativeRouteSupport.gs")!!
        using let reader = StreamReader(stream)
        let output = StringBuilder(reader.ReadToEnd().ReplaceLineEndings("\n"))
        let _ = output.Append("\npublic shared class NativeRouterTable {\n")
        let _ = output.Append("    public let All IReadOnlyList[NativeContractRoute] = Array.AsReadOnly([]NativeContractRoute{\n")
        for leaf in methods {
            let schema = leaf.Schema
            let access = Field(schema, "access")
            let flags = "ContractAccess(${Flag(access, "localAuthority")}, ${Flag(access, "noExtension")}, ${Flag(access, "ownerOnly")})"
            let implementation = Text(schema, "implName")
            let overrideLiteral = if implementation == "" { "nil" } else { Quote(implementation) }
            let declaresParams = Bool(leaf.HasParams)
            let rules = Rule(Field(schema, "params"), HashSet[JsonElement]())
            let ruleArg = if rules == nil { "" } else { ", []NativeParamRule{$rules}" }
            let _ = output.Append("        NativeContractRoute(${Quote(leaf.Method)}, ${Quote(leaf.Scope)}, ${Quote(leaf.Path)}, $declaresParams, $overrideLiteral, $flags, ${Quote(Text(schema, "stability"))}, ${Quote(Text(schema, "feature"))}, ${Quote(leaf.Visibility)}, ${Bool(leaf.Handling == "engine")}$ruleArg),\n")
        }
        let _ = output.Append("    })\n\n")
        let _ = output.Append("    public let RequiredCore IReadOnlyList[(bool, string)] = Array.AsReadOnly([](bool, string){\n")
        for entry in ProtocolV1.StableSurfaces.OrderBy(entry -> entry.Key.Item2, StringComparer.Ordinal).ThenBy(entry -> entry.Key.Item1) {
            if entry.Value.Feature == "core" {
                let (direction, method) = entry.Key
                let _ = output.Append("        (${Bool(direction == RpcDirection.Incoming)}, ${Quote(method)}),\n")
            }
        }
        let _ = output.Append("    })\n\n")
        let _ = output.Append("    public let InProcessOnly IReadOnlyList[string] = Array.AsReadOnly([]string{\n")
        for method in ProtocolV1.InProcessOnly {
            let _ = output.Append("        ${Quote(method)},\n")
        }
        let _ = output.Append("    })\n}\n")
        return output.ToString()
    }

    private func Rule(schema JsonElement, active HashSet[JsonElement],
                      member string? = nil, each bool = false, selectTag Func[(string?, string?)]? = nil) string? {
        if schema.ValueKind != JsonValueKind.Object || !reach.Reaches(schema) || !active.Add(schema) { return nil }
        try {
            let children = List[string]()
            let unions = Dictionary[string, Dictionary[JsonElement, (string?, string?)]](StringComparer.Ordinal)
            for edge in AdmissionEdges(schema, references) {
                let selectorFactory Func[(string?, string?)]? = if let keyword = edge.UnionKeyword {
                    () -> {
                        if unions.TryGetValue(keyword, out let cached) {
                            return cached.GetValueOrDefault(edge.Target)
                        }
                        let tags = UnionTags(schema, keyword, Field(schema, keyword))
                        unions.Add(keyword, tags)
                        return tags.GetValueOrDefault(edge.Target)
                    }
                } else { nil }
                if let child = Rule(edge.Target, active, edge.Member, edge.Each, selectorFactory) { children.Add(child) }
            }
            let experimental = Text(schema, "x-stability") == "experimental"
            let feature = Text(schema, "x-feature")
            if !experimental && feature == "" && children.Count == 0 { return nil }
            let nested = if children.Count == 0 { "" } else { ", []NativeParamRule{${String.Join(", ", children)}}" }
            let featureArg = if feature == "" { "nil" } else { Quote(feature) }
            let (tagKey, tagValue) = if let tag = selectTag { tag() } else { default((string?, string?)) }
            let selector = if selectTag != nil && AdmissionBranch.ExcludesNull(schema, references) {
                ", branchMatch: NativeParamBranchMatch.NonNull"
            } else { "" }
            return "NativeParamRule(${Optional(member)}, ${Bool(each)}, ${Optional(tagKey)}, ${Optional(tagValue)}, ${Bool(experimental)}, $featureArg$nested$selector)"
        } finally {
            let _ = active.Remove(schema)
        }
    }

    private func UnionTags(schema JsonElement, keyword string, choices JsonElement) Dictionary[JsonElement, (string?, string?)] {
        let arms = choices.EnumerateArray().Where(arm -> arm.ValueKind != JsonValueKind.False && !IsNullArm(arm)).ToArray()
        let tags = Dictionary[JsonElement, (string?, string?)]()
        if arms.Length == 1 && (choices.GetArrayLength() == 1 || AdmissionBranch.ExcludesNull(arms[0], references)) {
            return tags
        }
        if arms.Length > 0 {
            let literals = arms.Select(arm -> IntersectProtocolStringLiterals(
                references, [](JsonElement, JsonElement?){(arm, nil)}).Value).ToArray()
            if AddDistinctTags(arms, literals, "", tags) { return tags }
        }
        let unionTypes = DeclaredTypes.ForWire(references, schema, nil)
        if arms.Length > 0 && arms.All(arm ->
            (DeclaredTypes.ForWire(references, arm, nil) & unionTypes) == DeclaredTypes.Object) {
            let common = ObjectShape(references, schema, unconditionalOnly: true, protocolAssertions: true)
            let shapes = arms.Select(arm -> ObjectShape(references, arm, unconditionalOnly: true, protocolAssertions: true)).ToArray()
            for name in common.Required.Concat(shapes[0].Required).Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal) {
                if name.Length == 0 { continue }
                if !common.Required.Contains(name) && !shapes.All(shape -> shape.Required.Contains(name)) { continue }
                let values = shapes.Select(shape -> ResolveDiscriminator(references, common, shape, name).Value).ToArray()
                if AddDistinctTags(arms, values, name, tags) { return tags }
            }
        }
        throw InvalidDataException("${references.PathOf(schema)}/$keyword: parameter admission requires a unique required string discriminator")
    }

    // An arm is null-only when it admits no value except null, inline or
    // through (possibly chained) references. Cycles and unknowns count as non-null.
    private func IsNullArm(arm JsonElement) bool {
        let type = Field(arm, "type")
        return Text(arm, "type") == "null" ||
            (type.ValueKind == JsonValueKind.Array && NullChoices(type, true) == NullRule.Only) ||
            AnalyzeNull(references, arm, nil, HashSet[(JsonElement, JsonElement?)](), throughRaw: true) == NullRule.Only
    }

    private func AddDistinctTags(arms []JsonElement, values []string?, key string,
                                 tags Dictionary[JsonElement, (string?, string?)]) bool {
        if values.Any(value -> value == nil) || values.Distinct(StringComparer.Ordinal).Count() != arms.Length { return false }
        var i = 0
        while i < arms.Length {
            tags.Add(arms[i], (key, values[i]))
            i++
        }
        return true
    }

    private func Optional(value string?) string -> if value != nil { Quote(value) } else { "nil" }

    private func Flag(schema JsonElement, name string) string -> Bool(Field(schema, name).ValueKind == JsonValueKind.True)

    private func Bool(value bool) string -> if value { "true" } else { "false" }
}

// Matches the annotations that make Rule emit an entry for a schema itself.
func HasAdmissionAnnotation(schema JsonElement) bool ->
    Text(schema, "x-stability") == "experimental" || Text(schema, "x-feature") != ""

// Rule emission keeps per-path output, but a node whose admission edges reach no annotation always emits nothing.
// Caching that answer per node keeps shared annotation-free references linear and stays exact on cycles.
internal class AdmissionReach {
    private let references ApiReferences
    private let explored HashSet[JsonElement] = HashSet[JsonElement]()
    private let reaching HashSet[JsonElement] = HashSet[JsonElement]()
    private let predecessors Dictionary[JsonElement, List[JsonElement]] = Dictionary[JsonElement, List[JsonElement]]()

    internal init(references ApiReferences) {
        this.references = references
    }

    internal func Reaches(schema JsonElement) bool {
        if schema.ValueKind != JsonValueKind.Object { return false }
        if !explored.Contains(schema) { Explore(schema) }
        return reaching.Contains(schema)
    }

    private func Explore(root JsonElement) {
        // Explored nodes have complete closures, so they never point at the nodes found here.
        let pending = Stack[JsonElement]()
        let marked = Stack[JsonElement]()
        let _ = explored.Add(root)
        pending.Push(root)
        while pending.Count > 0 {
            let node = pending.Pop()
            var seed = HasAdmissionAnnotation(node)
            for edge in AdmissionEdges(node, references) {
                let target = edge.Target
                if target.ValueKind != JsonValueKind.Object { continue }
                if let sources = predecessors.GetValueOrDefault(target) {
                    sources.Add(node)
                } else {
                    predecessors.Add(target, List[JsonElement]([]JsonElement{node}))
                }
                if explored.Add(target) {
                    pending.Push(target)
                } else if reaching.Contains(target) {
                    seed = true
                }
            }
            if seed && reaching.Add(node) { marked.Push(node) }
        }
        while marked.Count > 0 {
            if predecessors.TryGetValue(marked.Pop(), out let sources) {
                for source in sources {
                    if reaching.Add(source) { marked.Push(source) }
                }
            }
        }
    }
}

internal data class AdmissionEdge(Path string, Target JsonElement, Member string?, Each bool, UnionKeyword string?)

func AdmissionEdges(schema JsonElement, references ApiReferences) List[AdmissionEdge] {
    let edges = List[AdmissionEdge]()
    let fields = Field(schema, "properties")
    if fields.ValueKind == JsonValueKind.Object {
        for field in fields.EnumerateObject() {
            edges.Add(AdmissionEdge("/properties/${SchemaRules.Escape(field.Name)}", field.Value, field.Name, false, nil))
        }
    }
    let items = Field(schema, "items")
    if items.ValueKind == JsonValueKind.Object {
        edges.Add(AdmissionEdge("/items", items, nil, true, nil))
    }
    if let target = references.Resolve(schema, Field(schema, "$$ref")) {
        edges.Add(AdmissionEdge("/$$ref", target, nil, false, nil))
    }
    for keyword in []string{"allOf", "oneOf", "anyOf"} {
        let branches = Field(schema, keyword)
        if branches.ValueKind != JsonValueKind.Array { continue }
        let choiceKeyword string? = if keyword != "allOf" { keyword } else { nil }
        var index = 0
        for branch in branches.EnumerateArray() {
            edges.Add(AdmissionEdge("/$keyword/$index", branch, nil, false, choiceKeyword))
            index++
        }
    }
    return edges
}
