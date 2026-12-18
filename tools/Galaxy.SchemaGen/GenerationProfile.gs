package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.Linq
import System.Text.Json

internal enum ProfileKeyword { Map, Ignored, Nested }

internal shared class GenerationProfile {
    internal func Check(inputs SchemaInputs) string? {
        let pending = Stack[(JsonElement, string, string)]()
        for file in []string{"lifecycle-diagnostics.schema.json", "session-events.schema.json", "api.schema.json"} {
            if inputs.Documents.TryGetValue(file, out let root) {
                pending.Push((root, file, ""))
            }
        }
        for (root, path) in inputs.References.ContractRoots.AsEnumerable().Reverse() {
            let separator = path.IndexOf('#')
            pending.Push((root, path.Substring(0, separator), path.Substring(separator + 1)))
        }
        let seen = HashSet[(string, string)]()
        while pending.TryPop(out let entry) {
            let (node, file, path) = entry
            if !seen.Add((file, path)) {
                continue
            }
            if node.ValueKind == JsonValueKind.Array {
                for offset in 0 ... node.GetArrayLength() {
                    let index = node.GetArrayLength() - offset - 1
                    pending.Push((node[index], file, "$path/${index.ToString(CultureInfo.InvariantCulture)}"))
                }
                continue
            }
            if node.ValueKind != JsonValueKind.Object {
                continue
            }
            if HasApplicableConditional(node) {
                return "SG025 $file#$path/if: applicable conditionals are not supported by the interim contract generation profile (#43)."
            }
            for field in node.EnumerateObject().Reverse() {
                let key = field.Name
                let value = field.Value
                let here = "$path/${SchemaRules.Escape(key)}"
                if key is "$$ref" or "$$dynamicRef" or "$$recursiveRef" {
                    if let pointer = Pointer(value) {
                        if let target = ResolvePointer(inputs.Documents[file], pointer) {
                            pending.Push((target, file, pointer))
                        }
                    } else {
                        return "SG026 $file#$here: '$key' must be a same-document JSON Pointer fragment in the interim contract generation profile (#43)."
                    }
                    continue
                }
                if key is "$$id" or "$$anchor" or "$$dynamicAnchor" {
                    if path != "" {
                        return "SG026 $file#$here: nested '$key' is not supported by the interim contract generation profile (#43)."
                    }
                    continue
                }
                // RPC member roots are already indexed with their authored paths.
                if file == "api.schema.json" && path == "" &&
                   (key is "server" or "session" or "clientSession" or "clientGlobal") {
                    continue
                }
                let kind = if key == "events" && path == "" && file == "session-events.schema.json" {
                    ProfileKeyword.Map
                } else { Classify(key) }
                if kind == ProfileKeyword.Map {
                    if value.ValueKind == JsonValueKind.Object {
                        for item in value.EnumerateObject().Reverse() {
                            pending.Push((item.Value, file, "$here/${SchemaRules.Escape(item.Name)}"))
                        }
                    }
                } else if kind == ProfileKeyword.Nested {
                    // This covers single-schema and schema-array keywords across drafts,
                    // as well as schema-shaped values under unrecognized keywords.
                    pending.Push((value, file, here))
                }
            }
        }
        return nil
    }

    private func Classify(name string) ProfileKeyword {
        return switch name {
            // Schema maps have names, not schema keywords, at their first level.
            case "properties" or "patternProperties" or "$$defs" or "definitions" or
                 "dependentSchemas" or "dependencies" or "callbacks": ProfileKeyword.Map
            // At this point any conditional is inert. Other entries carry instance data or names.
            case "if" or "then" or "else" or "const" or "enum" or "default" or "examples" or
                 "example" or "required" or "dependentRequired" or "$$vocabulary": ProfileKeyword.Ignored
            default: ProfileKeyword.Nested
        }
    }

    private func Pointer(node JsonElement) string? {
        if node.ValueKind != JsonValueKind.String {
            return nil
        }
        let authored = node.GetString()!!
        if !authored.StartsWith('#') || !UriReference.IsValid(authored) {
            return nil
        }
        let pointer = Uri.UnescapeDataString(authored.Substring(1))
        if pointer != "" && !pointer.StartsWith('/') {
            return nil
        }
        for i in 0 ... pointer.Length {
            if pointer[i] == '~' && (i + 1 == pointer.Length || (pointer[i + 1] != '0' && pointer[i + 1] != '1')) {
                return nil
            }
        }
        return pointer
    }

    private func ResolvePointer(root JsonElement, pointer string) JsonElement? {
        if pointer == "" {
            return root
        }
        var target = root
        for token in pointer.Substring(1).Split('/') {
            let name = token.Replace("~1", "/").Replace("~0", "~")
            if target.ValueKind == JsonValueKind.Object && target.TryGetProperty(name, out let value) {
                target = value
            } else if target.ValueKind == JsonValueKind.Array &&
                      int32.TryParse(name, NumberStyles.None, CultureInfo.InvariantCulture, out let index) &&
                      index.ToString(CultureInfo.InvariantCulture) == name && index < target.GetArrayLength() {
                target = target[index]
            } else {
                return nil
            }
        }
        return target
    }
}
