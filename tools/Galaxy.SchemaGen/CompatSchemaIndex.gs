package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Linq
import System.Text.Json

internal class CompatSchemaIndex {
    private let root JsonElement
    private let references ApiReferences = ApiReferences()
    private let position ApiPosition
    private let registrationErrors List[string] = List[string]()
    private let targets HashSet[JsonElement] = HashSet[JsonElement]()
    private let positionalTargets HashSet[JsonElement] = HashSet[JsonElement]()
    private let rules SchemaRules

    shared {
        private let standardApiGroups []string = []string{"server", "session", "clientSession", "clientGlobal"}
        private let schemaKeywords HashSet[string] = HashSet[string](StringComparer.Ordinal){
            "$$schema", "$$id", "$$ref", "$$defs", "$$comment", "$$anchor", "$$vocabulary",
            "$$recursiveRef", "$$recursiveAnchor", "title", "description", "definitions",
            "type", "properties", "patternProperties", "additionalProperties", "required",
            "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "items", "prefixItems",
            "additionalItems", "unevaluatedItems", "unevaluatedProperties", "contains",
            "propertyNames", "dependentSchemas", "dependencies", "dependentRequired",
            "enum", "const", "examples", "default", "format", "pattern", "minimum", "maximum",
            "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength",
            "minItems", "maxItems", "minContains", "maxContains", "minProperties", "maxProperties",
            "readOnly", "writeOnly", "uniqueItems", "contentEncoding", "contentMediaType",
            "contentSchema", "deprecated", "deprecatedSince", "x-deprecated-since", "x-replaced-by",
            "x-stability", "x-feature", "x-secret", "x-extensible-enum", "x-type", "x-money",
            "x-protocol-version", "protocolVersion"
        }

        internal func ApiGroupNames(root JsonElement, allowCustomGroups bool) []string {
            let names = List[string]()
            let seen = HashSet[string](StringComparer.Ordinal)
            for group in standardApiGroups {
                if Field(root, group).ValueKind == JsonValueKind.Object && seen.Add(group) {
                    names.Add(group)
                }
            }
            if allowCustomGroups && root.ValueKind == JsonValueKind.Object {
                for entry in root.EnumerateObject() {
                    if !schemaKeywords.Contains(entry.Name) && IsCustomGroup(entry.Value) && seen.Add(entry.Name) {
                        names.Add(entry.Name)
                    }
                }
            }
            return names.ToArray()
        }

        private func IsCustomGroup(node JsonElement) bool ->
            node.ValueKind == JsonValueKind.Object && node.GetPropertyCount() > 0 &&
            node.EnumerateObject().All(entry -> Text(entry.Value, "rpcMethod") != "" || IsCustomGroup(entry.Value))

        internal func IsApiLeaf(node JsonElement) bool -> Text(node, "rpcMethod") != ""

        internal func VisitApiGroup(node JsonElement, path string, visit Action[JsonElement, string]) {
            for entry in node.EnumerateObject() {
                if entry.Value.ValueKind != JsonValueKind.Object {
                    continue
                }
                let child = "$path/${SchemaRules.Escape(entry.Name)}"
                if IsApiLeaf(entry.Value) {
                    for field in []string{"params", "result"} {
                        if entry.Value.TryGetProperty(field, out let schema) {
                            visit(schema, "$child/$field")
                        }
                    }
                } else {
                    VisitApiGroup(entry.Value, child, visit)
                }
            }
        }
    }

    internal init(root JsonElement, file string = "", bundle CompatSchemaSet? = nil) {
        this.root = root
        let path = "$file#"
        position = ApiPosition(path, path)
        rules = SchemaRules(registrationErrors, references, true)
        rules.Check(root, path, position)
        if SchemaBundle.IsBundleSchema(file) {
            if let documents = bundle {
                RegisterBundlePeer(file, "api.schema.json", documents.Api)
                RegisterBundlePeer(file, "session-events.schema.json", documents.SessionEvents)
                RegisterBundlePeer(file, "lifecycle-diagnostics.schema.json", documents.LifecycleDiagnostics)
            }
        }
    }

    private func RegisterBundlePeer(file string, peer string, document JsonElement?) {
        if file == peer || document == nil { return }
        let path = "$peer#"
        let parent = ApiPosition(path, path)
        rules.Check(document.Value, path, parent)
        if peer == "api.schema.json" {
            for group in ApiGroupNames(document.Value, false) {
                VisitApiGroup(Field(document.Value, group), "$path/${SchemaRules.Escape(group)}",
                    (schema, here) -> rules.Check(schema, here, parent))
            }
        } else if peer == "session-events.schema.json" && Field(document.Value, "events").ValueKind == JsonValueKind.Object {
            for entry in Field(document.Value, "events").EnumerateObject() {
                rules.Check(entry.Value, "$path/events/${SchemaRules.Escape(entry.Name)}", parent)
            }
        }
    }

    private func Register(schema JsonElement, path string) {
        if schema.ValueKind == JsonValueKind.Object || SchemaRules.IsBoolean(schema) {
            rules.Check(schema, position.Path + path, position)
        }
    }

    internal func RegisterApiGroups(allowCustomGroups bool) {
        for group in ApiGroupNames(root, allowCustomGroups) {
            VisitApiGroup(Field(root, group), "/${SchemaRules.Escape(group)}", Register)
        }
    }

    internal func RegisterEvents() {
        let events = Field(root, "events")
        if events.ValueKind == JsonValueKind.Object {
            for entry in events.EnumerateObject() {
                Register(entry.Value, "/events/${SchemaRules.Escape(entry.Name)}")
            }
        }
    }

    internal func Validate(file string, errors List[string]) {
        references.CheckCompatTargets(file, position.Path, errors, targets, positionalTargets)
        for error in registrationErrors {
            if error.EndsWith("duplicate anchor in this schema resource.", StringComparison.Ordinal) {
                errors.Add("COMPAT $file $error")
            }
        }
    }

    internal func Resolve(site JsonElement, keyword string) JsonElement? {
        let reference = Field(site, keyword)
        return if keyword == "$$recursiveRef" {
            references.ResolveRecursive(site, reference, nil)
        } else {
            references.Resolve(site, reference)
        }
    }

    internal func IsSchemaSite(site JsonElement) bool -> references.IsSchemaSite(site)

    internal func IsReferenceTarget(node JsonElement) bool -> targets.Contains(node)

    internal func HasReferenceInto(node JsonElement, positionalOnly bool = false) bool ->
        ContainsTarget(node, if positionalOnly { positionalTargets } else { targets })

    internal func HasReferenceIntoExcept(node JsonElement, except HashSet[JsonElement]) bool ->
        ContainsTarget(node, references.LocalTargetsExcept(except))

    private func ContainsTarget(node JsonElement, selected HashSet[JsonElement]) bool {
        return selected.Count != 0 && (selected.Contains(node) ||
            (node.ValueKind == JsonValueKind.Object && node.EnumerateObject().Any(entry -> ContainsTarget(entry.Value, selected))) ||
            (node.ValueKind == JsonValueKind.Array && node.EnumerateArray().Any(entry -> ContainsTarget(entry, selected))))
    }
}
