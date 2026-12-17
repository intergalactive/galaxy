package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Text.Json

internal enum SessionDeclaration { Missing, Declared, Unresolved, Visiting }

internal class ApiPosition {
    internal let Path string
    internal let Resource string
    internal let Children List[(string, JsonElement)] = List[(string, JsonElement)]()

    internal init(path string, resource string) {
        Path = path
        Resource = resource
    }
}

// Index only the positions visited by the schema walker. A fragment is relative
// to the resource containing the reference, not necessarily the API document.
internal class ApiReferences {
    private let positions Dictionary[string, JsonElement] = Dictionary[string, JsonElement](StringComparer.Ordinal)
    private let anchors Dictionary[(string, string), JsonElement] = Dictionary[(string, string), JsonElement]()
    private let schemas Dictionary[JsonElement, ApiPosition] = Dictionary[JsonElement, ApiPosition]()

    internal func Register(node JsonElement, path string, parent ApiPosition, errors List[string]) ApiPosition {
        positions[path] = node
        let nested = node.ValueKind == JsonValueKind.Object && node.TryGetProperty("$$id", out _)
        let resource = if nested { path } else { parent.Resource }
        let position = ApiPosition(path, resource)
        if node.ValueKind == JsonValueKind.Object {
            schemas[node] = position
            parent.Children.Add((path.Substring(parent.Path.Length), node))
            if node.TryGetProperty("$$anchor", out let anchor) && anchor.ValueKind == JsonValueKind.String &&
               !anchors.TryAdd((resource, anchor.GetString()!!), node) {
                errors.Add("SG003 $path/$$anchor: duplicate anchor in this schema resource.")
            }
        }
        return position
    }

    internal func CheckLocalTargets(errors List[string]) {
        for entry in schemas {
            let node = entry.Key
            if node.TryGetProperty("$$ref", out let reference) && reference.ValueKind == JsonValueKind.String {
                let text = reference.GetString()!!
                if text.StartsWith('#') && Resolve(node, reference) == nil && UriReference.IsValid(text) {
                    errors.Add("SG023 ${entry.Value.Path}/$$ref: unresolved local schema reference '$text'.")
                }
            }
        }
    }

    internal func Resolve(node JsonElement, reference JsonElement) JsonElement? {
        if reference.ValueKind != JsonValueKind.String {
            return nil
        }
        let text = reference.GetString()!!
        if !text.StartsWith('#') {
            return nil
        }
        let resource = schemas[node].Resource
        let fragment = Uri.UnescapeDataString(text.Substring(1))
        if fragment.StartsWith('/') || fragment.Length == 0 {
            if positions.TryGetValue(resource + fragment, out let target) {
                return target
            }
        } else if anchors.TryGetValue((resource, fragment), out let named) {
            return named
        }
        return nil
    }

    // Follow references for SG023 without validating the same authored keywords twice.
    internal func CheckExperimental(node JsonElement, path string, errors List[string], seen HashSet[JsonElement]) {
        if node.ValueKind != JsonValueKind.Object || !seen.Add(node) {
            return
        }
        if node.TryGetProperty("$$ref", out let reference) {
            if let target = Resolve(node, reference) {
                CheckExperimental(target, "$path -> ${reference.GetString()}", errors, seen)
            }
        }
        if node.TryGetProperty("x-stability", out let marker) && marker.ValueKind == JsonValueKind.String && marker.GetString() == "stable" {
            errors.Add("SG023 $path/x-stability: experimental leaves cannot declare stable members.")
        }
        for (suffix, child) in schemas[node].Children {
            CheckExperimental(child, path + suffix, errors, seen)
        }
    }
}

// Inspect the object composed by a params or result schema. Nested property schemas
// describe a different object and cannot supply an enclosing sessionId.
internal class ApiShape {
    private let api ApiReferences
    private let errors List[string]
    private let method string
    private let stableMembers HashSet[string]?
    private let references Dictionary[JsonElement, SessionDeclaration] = Dictionary[JsonElement, SessionDeclaration]()

    internal init(api ApiReferences, errors List[string], method string, stableMembers HashSet[string]?) {
        this.api = api
        this.errors = errors
        this.method = method
        this.stableMembers = stableMembers
    }

    internal func Check(schema JsonElement, path string, sessionScoped bool) {
        let declaration = Inspect(schema, path)
        if sessionScoped && declaration != SessionDeclaration.Declared {
            errors.Add("SG011 $path/properties: params must resolve and declare 'sessionId' in every alternative.")
        }
    }

    private func Inspect(schema JsonElement, path string) SessionDeclaration {
        if schema.ValueKind != JsonValueKind.Object {
            return SessionDeclaration.Missing
        }
        var declared = false
        if schema.TryGetProperty("properties", out let fields) && fields.ValueKind == JsonValueKind.Object {
            declared = fields.TryGetProperty("sessionId", out _)
            if let members = stableMembers {
                for field in fields.EnumerateObject() {
                    let stable = members.Contains(field.Name)
                    let experimental = field.Value.ValueKind == JsonValueKind.Object &&
                        field.Value.TryGetProperty("x-stability", out let marker) &&
                        marker.ValueKind == JsonValueKind.String && marker.GetString() == "experimental"
                    if stable && experimental {
                        errors.Add("SG023 $path/properties/${SchemaRules.Escape(field.Name)}: stable '$method' member cannot be experimental.")
                    } else if !stable && !experimental {
                        errors.Add("SG023 $path/properties/${SchemaRules.Escape(field.Name)}: '$method' member requires x-stability: 'experimental'.")
                    }
                }
            }
        }

        var unresolved = false
        if schema.TryGetProperty("$$ref", out let reference) {
            let status = InspectReference(schema, reference, path)
            unresolved = status == SessionDeclaration.Unresolved
            declared = declared || status == SessionDeclaration.Declared
        }

        // Conditional members affect this object but cannot guarantee a sessionId.
        for keyword in []string{"then", "else"} {
            if schema.TryGetProperty(keyword, out let branch) {
                if Inspect(branch, "$path/$keyword") == SessionDeclaration.Unresolved {
                    unresolved = true
                }
            }
        }
        for keyword in []string{"dependentSchemas", "dependencies"} {
            if schema.TryGetProperty(keyword, out let branches) && branches.ValueKind == JsonValueKind.Object {
                for branch in branches.EnumerateObject() {
                    if Inspect(branch.Value, "$path/$keyword/${SchemaRules.Escape(branch.Name)}") == SessionDeclaration.Unresolved {
                        unresolved = true
                    }
                }
            }
        }

        for keyword in []string{"allOf", "anyOf", "oneOf"} {
            if !schema.TryGetProperty(keyword, out let branches) || branches.ValueKind != JsonValueKind.Array {
                continue
            }
            var count = 0
            var index = 0
            for branch in branches.EnumerateArray() {
                let status = Inspect(branch, "$path/$keyword/$index")
                if status == SessionDeclaration.Unresolved {
                    unresolved = true
                } else if status == SessionDeclaration.Declared {
                    count++
                }
                index++
            }
            // allOf merges declarations. An alternative alone must cover every possible branch.
            if count > 0 && (keyword == "allOf" || count == index) {
                declared = true
            }
        }
        if unresolved {
            return SessionDeclaration.Unresolved
        }
        return if declared { SessionDeclaration.Declared } else { SessionDeclaration.Missing }
    }

    private func InspectReference(schema JsonElement, reference JsonElement, path string) SessionDeclaration {
        if let target = api.Resolve(schema, reference) {
            if references.TryGetValue(target, out let status) {
                if status == SessionDeclaration.Visiting {
                    if stableMembers != nil {
                        errors.Add("SG023 $path/$$ref: cyclic reference prevents checking '$method' members.")
                    }
                    return SessionDeclaration.Unresolved
                }
                return status
            }
            // Track the resolved schema, since identical fragments can refer to different resources.
            references[target] = SessionDeclaration.Visiting
            references[target] = Inspect(target, "$path -> ${reference.GetString()}")
            return references[target]
        }
        // CheckLocalTargets already reports missing fragments; SG003 covers invalid URIs.
        if stableMembers != nil && reference.ValueKind == JsonValueKind.String {
            let text = reference.GetString()!!
            if !text.StartsWith('#') && UriReference.IsValid(text) {
                errors.Add("SG023 $path/$$ref: cannot resolve '$text' to check '$method' members.")
            }
        }
        return SessionDeclaration.Unresolved
    }
}
