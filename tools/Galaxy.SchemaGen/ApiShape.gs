package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.Text.Json

internal enum SessionDeclaration { Missing, Declared, Unresolved }

// Inspect the object composed by a params or result schema. Nested property schemas
// describe a different object and cannot supply an enclosing sessionId.
internal class ApiShape {
    private let api JsonElement
    private let errors List[string]
    private let method string
    private let part string
    private let references Dictionary[string, SessionDeclaration] = Dictionary[string, SessionDeclaration](StringComparer.Ordinal)

    internal init(api JsonElement, errors List[string], method string, part string) {
        this.api = api
        this.errors = errors
        this.method = method
        this.part = part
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
            for field in fields.EnumerateObject() {
                if let stable = ProtocolV1.StableMember(method, part, field.Name) {
                    let experimental = field.Value.ValueKind == JsonValueKind.Object &&
                        field.Value.TryGetProperty("x-stability", out let marker) &&
                        marker.ValueKind == JsonValueKind.String && marker.GetString() == "experimental"
                    if stable && experimental {
                        errors.Add("SG023 $path/properties/${field.Name}: stable '$method' member cannot be experimental.")
                    } else if !stable && !experimental {
                        errors.Add("SG023 $path/properties/${field.Name}: '$method' member requires x-stability: 'experimental'.")
                    }
                }
            }
        }

        var unresolved = false
        if schema.TryGetProperty("$$ref", out let reference) {
            let status = InspectReference(reference, path)
            unresolved = status == SessionDeclaration.Unresolved
            declared = declared || status == SessionDeclaration.Declared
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

    private func InspectReference(reference JsonElement, path string) SessionDeclaration {
        if reference.ValueKind != JsonValueKind.String {
            return SessionDeclaration.Unresolved
        }
        let pointer = reference.GetString()!!
        if references.TryGetValue(pointer, out let status) {
            return status
        }
        // Mark in-progress references before descending; reuse completed results across alternatives.
        references[pointer] = SessionDeclaration.Unresolved
        if let target = Resolve(api, pointer) {
            references[pointer] = Inspect(target, "$path -> $pointer")
        }
        return references[pointer]
    }

    shared {
        internal func Resolve(root JsonElement, reference string) JsonElement? {
            if !reference.StartsWith("#/", StringComparison.Ordinal) {
                return nil
            }
            var node = root
            for token in Uri.UnescapeDataString(reference.Substring(2)).Split('/') {
                let segment = token.Replace("~1", "/").Replace("~0", "~")
                if segment.Replace("~", "~0").Replace("/", "~1") != token {
                    return nil
                }
                if node.ValueKind == JsonValueKind.Object && node.TryGetProperty(segment, out let child) {
                    node = child
                } else if node.ValueKind == JsonValueKind.Array &&
                          int32.TryParse(segment, NumberStyles.None, CultureInfo.InvariantCulture, out let index) &&
                          segment == index.ToString(CultureInfo.InvariantCulture) && index < node.GetArrayLength() {
                    node = node[index]
                } else {
                    return nil
                }
            }
            return node
        }
    }
}
