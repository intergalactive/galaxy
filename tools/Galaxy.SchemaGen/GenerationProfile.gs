package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.Linq
import System.Text.Json

internal enum ProfileKeyword { Map, Ignored, Single, List, Either, Unknown }

internal shared class GenerationProfile {
    internal func Check(inputs SchemaInputs) string? {
        let pending = Stack[(JsonElement, string, string, bool)]()
        for file in []string{"lifecycle-diagnostics.schema.json", "session-events.schema.json", "api.schema.json"} {
            if inputs.Documents.TryGetValue(file, out let root) {
                pending.Push((root, file, "", true))
            }
        }
        for (root, path) in inputs.References.ContractRoots.AsEnumerable().Reverse() {
            let separator = path.IndexOf('#')
            pending.Push((root, path.Substring(0, separator), path.Substring(separator + 1), true))
        }
        let positions = Dictionary[(string, string), JsonElement]()
        let schemaSites = List[(JsonElement, string, string)]()
        let objectSites = List[(JsonElement, string, string)]()
        let references = List[(string, string, string, string)]()
        while pending.TryPop(out let entry) {
            let (node, file, path, schemaSlot) = entry
            if schemaSlot && (node.ValueKind == JsonValueKind.Object || SchemaRules.IsBoolean(node)) {
                positions[(file, path)] = node
            }
            if node.ValueKind == JsonValueKind.Array {
                PushArray(pending, node, file, path, false)
                continue
            }
            if node.ValueKind != JsonValueKind.Object {
                continue
            }
            if HasApplicableConditional(node) {
                return "SG025 $file#$path/if: applicable conditionals are not supported by the interim contract generation profile (#43)."
            }
            if schemaSlot {
                schemaSites.Add((node, file, path))
                for field in node.EnumerateObject() {
                    if IsObjectApplicator(field.Name) {
                        objectSites.Add((node, file, "$path/${SchemaRules.Escape(field.Name)}"))
                        break
                    }
                }
            }
            for field in node.EnumerateObject().Reverse() {
                let key = field.Name
                let value = field.Value
                let here = "$path/${SchemaRules.Escape(key)}"
                if key is "$$ref" or "$$dynamicRef" or "$$recursiveRef" {
                    if let pointer = Pointer(value) {
                        references.Add((file, here, key, pointer))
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
                if kind == ProfileKeyword.Map && value.ValueKind == JsonValueKind.Object {
                    for item in value.EnumerateObject().Reverse() {
                        pending.Push((item.Value, file, "$here/${SchemaRules.Escape(item.Name)}", schemaSlot))
                    }
                } else if (kind is ProfileKeyword.List or ProfileKeyword.Either) && value.ValueKind == JsonValueKind.Array {
                    PushArray(pending, value, file, here, schemaSlot)
                } else if kind != ProfileKeyword.Ignored {
                    // Inspect unknown values conservatively without making them reference targets.
                    pending.Push((value, file, here, schemaSlot && (kind is ProfileKeyword.Single or ProfileKeyword.Either)))
                }
            }
        }
        // Check the completed document index, not the contents of a reference target in isolation.
        for (file, path, key, pointer) in references {
            if !positions.ContainsKey((file, pointer)) {
                return "SG026 $file#$path: '$key' target '#$pointer' must resolve to an object or boolean schema position in the interim contract generation profile (#43)."
            }
        }
        for (node, file, path) in objectSites {
            let effective = DeclaredTypes.Analyze(node, schema -> {
                if let pointer = Pointer(Field(schema, "$$ref")) {
                    if positions.TryGetValue((file, pointer), out let target) {
                        return target
                    }
                }
                return nil
            })
            if (effective & DeclaredTypes.Object) == 0 {
                return "SG027 $file#$path: object keyword requires an effective type that admits objects in the interim contract generation profile (#43)."
            }
        }
        for (node, file, path) in schemaSites {
            if let error = CheckForm(node, file, path, positions) {
                return error
            }
        }
        return nil
    }

    private func Unsupported(file string, path string, keyword string) string ->
        "SG028 $file#$path: '$keyword' is unsupported in the interim contract generation profile (#43)."

    private func CheckForm(node JsonElement, file string, path string,
                           positions Dictionary[(string, string), JsonElement]) string? {
        let reference = Field(node, "$$ref").ValueKind != JsonValueKind.Undefined
        for field in node.EnumerateObject() {
            let key = field.Name
            let here = "$path/${SchemaRules.Escape(key)}"
            let value = field.Value
            if path == "" {
                if (key == "$$schema" && value.ValueKind == JsonValueKind.String &&
                    value.GetString() == "https://json-schema.org/draft/2019-09/schema") ||
                   (file == "api.schema.json" && (key is "server" or "session" or "clientSession" or "clientGlobal")) ||
                   (file == "session-events.schema.json" && key == "events") {
                    continue
                }
            }
            if reference && key != "$$ref" && !IsReferenceSibling(key, value) {
                return Unsupported(file, here, key)
            }
            let allowed = switch key {
                case "$$ref": true // SG026 already checked the target.
                case "title" or "description": value.ValueKind == JsonValueKind.String
                case "examples": value.ValueKind == JsonValueKind.Array
                case "deprecated" or "x-secret": SchemaRules.IsBoolean(value)
                case "type": IsType(value)
                case "properties" or "patternProperties" or "$$defs" or "definitions" or "callbacks": IsSchemaMap(value)
                case "required" or "x-extensible-enum": IsStringList(value)
                case "additionalProperties" or "items": IsSchema(value)
                case "allOf" or "anyOf" or "oneOf":
                    value.ValueKind == JsonValueKind.Array && value.GetArrayLength() > 0 && value.EnumerateArray().All(IsSchema)
                case "const": value.ValueKind is JsonValueKind.String or JsonValueKind.Null
                case "enum": value.ValueKind == JsonValueKind.Array && value.GetArrayLength() > 0 &&
                             value.EnumerateArray().All(item -> item.ValueKind is JsonValueKind.String or JsonValueKind.Null)
                case "minLength" or "maxLength": value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out let size) && size >= 0
                case "format": value.ValueKind == JsonValueKind.String &&
                               value.GetString() is "date-time" or "uuid" or "int64" or "uint64"
                case "x-type": value.ValueKind == JsonValueKind.String && value.GetString() is "decimal" or "uint64"
                case "x-money": value.ValueKind == JsonValueKind.True
                case "x-stability": value.ValueKind == JsonValueKind.String && value.GetString() == "experimental"
                default: false
            }
            if !allowed {
                return Unsupported(file, here, key)
            }
        }
        return CheckComposition(node, file, path, positions)
    }

    private func IsReferenceSibling(key string, value JsonElement) bool ->
        (key is "title" or "description" or "$$defs" or "definitions" or "x-stability") ||
        (key == "const" && value.ValueKind == JsonValueKind.String) ||
        (key == "enum" && IsStringList(value) && value.GetArrayLength() == 1)

    private func IsSchema(value JsonElement) bool ->
        value.ValueKind == JsonValueKind.Object || SchemaRules.IsBoolean(value)

    private func IsSchemaMap(value JsonElement) bool ->
        value.ValueKind == JsonValueKind.Object && value.EnumerateObject().All(entry -> IsSchema(entry.Value))

    private func IsStringList(value JsonElement) bool ->
        value.ValueKind == JsonValueKind.Array && value.EnumerateArray().All(item -> item.ValueKind == JsonValueKind.String)

    private func IsType(value JsonElement) bool ->
        if value.ValueKind == JsonValueKind.Array {
            value.GetArrayLength() > 0 && value.EnumerateArray().All(IsTypeName)
        } else { IsTypeName(value) }

    private func IsTypeName(value JsonElement) bool ->
        value.ValueKind == JsonValueKind.String &&
        value.GetString() is "object" or "array" or "string" or "integer" or "number" or "boolean" or "null"

    // Representation annotations are supported on plain schemas, not on the
    // value path of a composition. Properties/items introduce independent values.
    private func CheckComposition(node JsonElement, file string, path string,
                                  positions Dictionary[(string, string), JsonElement]) string? {
        let pending = Stack[(JsonElement, string, bool)]()
        if !HasComposition(node) {
            return nil
        }
        pending.Push((node, path, false))
        let visited = HashSet[(JsonElement, bool)]()
        while pending.TryPop(out let entry) {
            let (part, at, conjunction) = entry
            if !visited.Add((part, conjunction)) {
                continue
            }
            for key in []string{"x-type", "x-money", "format", "items"} {
                let val = Field(part, key)
                if val.ValueKind != JsonValueKind.Undefined &&
                   (key != "items" || conjunction || HasComposition(part)) &&
                   (key != "format" || Text(part, key) is "int64" or "uint64") {
                    return Unsupported(file, "$at/$key", key)
                }
            }
            if let target = Pointer(Field(part, "$$ref")) {
                if positions.TryGetValue((file, target), out let schema) {
                    pending.Push((schema, target, conjunction))
                }
            }
            PushComposition(pending, part, at, conjunction)
        }
        return nil
    }

    private func HasComposition(node JsonElement) bool ->
        Field(node, "allOf").ValueKind == JsonValueKind.Array ||
        Field(node, "anyOf").ValueKind == JsonValueKind.Array ||
        Field(node, "oneOf").ValueKind == JsonValueKind.Array

    private func PushComposition(pending Stack[(JsonElement, string, bool)], node JsonElement,
                                 path string, conjunction bool) {
        for key in []string{"allOf", "anyOf", "oneOf"} {
            let arms = Field(node, key)
            if arms.ValueKind == JsonValueKind.Array {
                for i in 0 ... arms.GetArrayLength() {
                    pending.Push((arms[i], "$path/$key/$i", conjunction || key == "allOf"))
                }
            }
        }
    }

    private func IsObjectApplicator(name string) bool ->
        name is "properties" or "patternProperties" or "additionalProperties" or "required" or "propertyNames" or
                "dependentSchemas" or "dependentRequired" or "dependencies" or "propertyDependencies" or
                "minProperties" or "maxProperties" or "unevaluatedProperties"

    private func PushArray(pending Stack[(JsonElement, string, string, bool)], node JsonElement,
                           file string, path string, schemaSlot bool) {
        for offset in 0 ... node.GetArrayLength() {
            let index = node.GetArrayLength() - offset - 1
            pending.Push((node[index], file, "$path/${index.ToString(CultureInfo.InvariantCulture)}", schemaSlot))
        }
    }

    private func Classify(name string) ProfileKeyword {
        return switch name {
            // Schema maps have names, not schema keywords, at their first level.
            case "properties" or "patternProperties" or "$$defs" or "definitions" or
                 "dependentSchemas" or "dependencies" or "callbacks": ProfileKeyword.Map
            case "allOf" or "anyOf" or "oneOf" or "prefixItems": ProfileKeyword.List
            case "not" or "if" or "then" or "else" or "additionalItems" or "contains" or "unevaluatedItems" or
                 "additionalProperties" or "unevaluatedProperties" or "propertyNames" or "contentSchema": ProfileKeyword.Single
            case "items" or "extends" or "disallow" or "type": ProfileKeyword.Either
            // These keywords carry instance data or names, not schemas.
            case "const" or "enum" or "default" or "examples" or
                 "example" or "required" or "dependentRequired" or "$$vocabulary": ProfileKeyword.Ignored
            default: ProfileKeyword.Unknown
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
}
