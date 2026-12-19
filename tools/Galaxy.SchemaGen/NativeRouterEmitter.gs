package Galaxy.Tools.SchemaGen

import Json.Schema
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Text.Json

internal class NativeRouterEmitter {
    private let references ApiReferences
    private let buildOptions BuildOptions = BuildOptions{
        SchemaRegistry: SchemaRegistry{Fetch: (_, _) -> nil},
        Dialect: Dialect.Draft201909
    }
    private let resourceUris Lazy[Dictionary[string, Uri]]

    internal init(api JsonElement, references ApiReferences) {
        this.references = references
        resourceUris = Lazy[Dictionary[string, Uri]](() -> RegisterResources(api))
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
                      member string? = nil, each bool = false, tagKey string? = nil, tagValue string? = nil,
                      choiceBranch bool = false) string? {
        if schema.ValueKind != JsonValueKind.Object || !active.Add(schema) { return nil }
        try {
            let children = List[string]()
            let fields = Field(schema, "properties")
            if fields.ValueKind == JsonValueKind.Object {
                for field in fields.EnumerateObject() {
                    if let child = Rule(field.Value, active, member: field.Name) { children.Add(child) }
                }
            }
            if let items = Rule(Field(schema, "items"), active, each: true) { children.Add(items) }
            let target = references.Resolve(schema, Field(schema, "$$ref"))
            if target != nil {
                if let child = Rule(target.Value, active) { children.Add(child) }
            }
            let bases = Field(schema, "allOf")
            if bases.ValueKind == JsonValueKind.Array {
                for part in bases.EnumerateArray() {
                    if let child = Rule(part, active) { children.Add(child) }
                }
            }
            for keyword in []string{"oneOf", "anyOf"} {
                let choices = Field(schema, keyword)
                if choices.ValueKind == JsonValueKind.Array {
                    for part in choices.EnumerateArray() {
                        let (key, value) = Tag(part, references, HashSet[JsonElement]())
                        if let child = Rule(part, active, tagKey: key, tagValue: value, choiceBranch: true) {
                            children.Add(child)
                        }
                    }
                }
            }
            let experimental = Text(schema, "x-stability") == "experimental"
            let feature = Text(schema, "x-feature")
            if !experimental && feature == "" && children.Count == 0 { return nil }
            let nested = if children.Count == 0 { "" } else { ", []NativeParamRule{${String.Join(", ", children)}}" }
            let featureArg = if feature == "" { "nil" } else { Quote(feature) }
            let selector = if choiceBranch { NullSelector(schema) } else { "" }
            return "NativeParamRule(${Optional(member)}, ${Bool(each)}, ${Optional(tagKey)}, ${Optional(tagValue)}, ${Bool(experimental)}, $featureArg$nested$selector)"
        } finally {
            let _ = active.Remove(schema)
        }
    }

    private func NullSelector(schema JsonElement) string {
        try {
            if (DeclaredTypes.ForWire(references, schema, nil) & DeclaredTypes.Null) == 0 || !MatchesNull(schema) {
                return ", branchMatch: NativeParamBranchMatch.NonNull"
            }
            // The wire-shape hint can still rule out non-null values; it never decides whether null matches.
            if AnalyzeNull(references, schema, nil, HashSet[(JsonElement, JsonElement?)]()) == NullRule.Only {
                return ", branchMatch: NativeParamBranchMatch.NullOnly"
            }
        } catch (Exception) {
            // An indeterminate branch keeps its restriction, including for null.
        }
        return ""
    }

    private func RegisterResources(api JsonElement) Dictionary[string, Uri] {
        let paths = Dictionary[string, Uri](StringComparer.Ordinal)
        let rootPath = references.PathOf(api)
        let retrievalUri = Uri("https://galaxy.invalid/api.schema.json")
        let rootUri = Uri(retrievalUri, Text(api, "$$id"))
        buildOptions.SchemaRegistry.Register(JsonElementBaseDocument(api, rootUri))
        paths.Add(rootPath, rootUri)
        for (resource, path, parent) in references.EmbeddedResources {
            if paths.TryGetValue(parent, out let baseUri) && Uri.TryCreate(baseUri, Text(resource, "$$id"), out let uri) {
                buildOptions.SchemaRegistry.Register(JsonElementBaseDocument(resource, uri))
                paths.Add(path, uri)
            }
        }
        return paths
    }

    private func MatchesNull(schema JsonElement) bool {
        let resource = references.ResourceOf(schema)
        let path = references.PathOf(schema)
        let pointer = string.Join("/", path.Substring(resource.Length).Split('/').Select(Uri.EscapeDataString))
        let branch = JsonSchemaBuilder().Ref(Uri(resourceUris.Value[resource], "#$pointer")).Build(buildOptions)
        return branch.Evaluate(JsonElement.Parse("null"), EvaluationOptions{OutputFormat: OutputFormat.Flag}).IsValid
    }

    private func Tag(schema JsonElement, references ApiReferences, seen HashSet[JsonElement]) (string?, string?) {
        if schema.ValueKind != JsonValueKind.Object || !seen.Add(schema) { return (nil, nil) }
        let literal = Literal(schema, references)
        if literal != nil { return ("", literal) }
        let fields = Field(schema, "properties")
        let required = Field(schema, "required")
        if fields.ValueKind == JsonValueKind.Object && required.ValueKind == JsonValueKind.Array {
            for key in required.EnumerateArray() {
                let name = key.GetString()!!
                if let value = Literal(Field(fields, name), references) { return (name, value) }
            }
        }
        if let target = references.Resolve(schema, Field(schema, "$$ref")) {
            let tag = Tag(target, references, seen)
            if tag.Item2 != nil { return tag }
        }
        let bases = Field(schema, "allOf")
        if bases.ValueKind == JsonValueKind.Array {
            for part in bases.EnumerateArray() {
                let tag = Tag(part, references, seen)
                if tag.Item2 != nil { return tag }
            }
        }
        return (nil, nil)
    }

    private func Literal(schema JsonElement, references ApiReferences) string? ->
        IntersectProtocolStringLiterals(references, [](JsonElement, JsonElement?){(schema, nil)}).Value

    private func Optional(value string?) string -> if value != nil { Quote(value) } else { "nil" }

    private func Flag(schema JsonElement, name string) string -> Bool(Field(schema, name).ValueKind == JsonValueKind.True)

    private func Bool(value bool) string -> if value { "true" } else { "false" }
}
