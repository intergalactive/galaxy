package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Text.Json
import System.Text.RegularExpressions

internal class SchemaRules {
    private let errors List[string]
    private let features Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    private let experimentalRefs HashSet[string] = HashSet[string](StringComparer.Ordinal)
    internal let KnownFeatures HashSet[string] = HashSet[string](ProtocolV1.FeatureCatalog, StringComparer.Ordinal)

    internal init(errors List[string]) {
        this.errors = errors
    }

    shared {
        internal func IsBoolean(value JsonElement) bool {
            return value.ValueKind == JsonValueKind.True || value.ValueKind == JsonValueKind.False
        }
    }

    // Follow schema-valued keywords, not instance data (e.g. examples or properties named "deprecated").
    internal func Check(node JsonElement, path string, experimentalApi JsonElement?) {
        if IsBoolean(node) {
            return
        }
        if node.ValueKind != JsonValueKind.Object {
            errors.Add("SG003 $path: expected a schema object or boolean.")
            return
        }
        CheckAnnotations(node, path, experimentalApi)
        for field in node.EnumerateObject() {
            let key = field.Name
            let value = field.Value
            let here = "$path/$key"
            let kind = value.ValueKind
            var valid = true
            switch key {
                case "properties" or "patternProperties" or "definitions" or "$$defs" or "dependentSchemas" or
                     "dependencies" or "dependentRequired" or "$$vocabulary" {
                    valid = CheckMap(key, value, here, experimentalApi)
                }
                case "allOf" or "anyOf" or "oneOf" {
                    valid = CheckSchemaArray(value, here, experimentalApi)
                }
                case "items" {
                    if kind == JsonValueKind.Array {
                        valid = CheckSchemaArray(value, here, experimentalApi)
                    } else {
                        Check(value, here, experimentalApi)
                    }
                }
                case "additionalItems" or "additionalProperties" or "unevaluatedItems" or "unevaluatedProperties" or
                     "contains" or "propertyNames" or "not" or "if" or "then" or "else" or "contentSchema" {
                    Check(value, here, experimentalApi)
                }
                case "type" {
                    valid = IsType(value) || StringList(value, false, true)
                }
                case "required" {
                    valid = StringList(value, true, false)
                }
                case "enum" or "examples" {
                    valid = kind == JsonValueKind.Array
                }
                case "title" or "description" or "format" or "pattern" or "contentEncoding" or "contentMediaType" or
                     "$$comment" or "$$recursiveRef" or "$$schema" {
                    valid = kind == JsonValueKind.String
                }
                case "$$ref" {
                    valid = kind == JsonValueKind.String
                    if valid && experimentalApi != nil {
                        CheckExperimentalReference(experimentalApi, value.GetString()!!, path)
                    }
                }
                case "$$id" {
                    valid = kind == JsonValueKind.String && Regex.IsMatch(value.GetString()!!, "^[^#]*#?$")
                }
                case "$$anchor" {
                    valid = kind == JsonValueKind.String && Regex.IsMatch(value.GetString()!!, "^[A-Za-z][-A-Za-z0-9.:_]*$")
                }
                case "readOnly" or "writeOnly" or "uniqueItems" or "$$recursiveAnchor" {
                    valid = IsBoolean(value)
                }
                case "minimum" or "maximum" or "exclusiveMinimum" or "exclusiveMaximum" {
                    valid = kind == JsonValueKind.Number
                }
                case "multipleOf" {
                    valid = kind == JsonValueKind.Number && value.GetDouble() > 0
                }
                case "minLength" or "maxLength" or "minItems" or "maxItems" or "minContains" or "maxContains" or
                     "minProperties" or "maxProperties" {
                    valid = kind == JsonValueKind.Number && value.GetDouble() >= 0 && double.IsInteger(value.GetDouble())
                }
            }
            if !valid {
                errors.Add("SG003 $here: invalid draft 2019-09 '$key' value.")
            }
        }
    }

    private func CheckMap(key string, value JsonElement, path string, experimentalApi JsonElement?) bool {
        if value.ValueKind != JsonValueKind.Object {
            return false
        }
        for item in value.EnumerateObject() {
            let here = "$path/${item.Name}"
            if key == "$$vocabulary" {
                if !IsBoolean(item.Value) {
                    errors.Add("SG003 $here: expected a boolean vocabulary flag.")
                }
            } else if key == "dependentRequired" || (key == "dependencies" && item.Value.ValueKind == JsonValueKind.Array) {
                if !StringList(item.Value, true, false) {
                    errors.Add("SG003 $here: expected an array of unique strings.")
                }
            } else {
                Check(item.Value, here, experimentalApi)
            }
        }
        return true
    }

    private func CheckSchemaArray(value JsonElement, path string, experimentalApi JsonElement?) bool {
        if value.ValueKind != JsonValueKind.Array || value.GetArrayLength() == 0 {
            return false
        }
        var index = 0
        for item in value.EnumerateArray() {
            Check(item, "$path/$index", experimentalApi)
            index++
        }
        return true
    }

    private func IsType(value JsonElement) bool {
        if value.ValueKind != JsonValueKind.String {
            return false
        }
        return switch value.GetString() {
            case "null" or "boolean" or "object" or "array" or "number" or "string" or "integer": true
            default: false
        }
    }

    private func StringList(value JsonElement, allowEmpty bool, typesOnly bool) bool {
        if value.ValueKind != JsonValueKind.Array || (!allowEmpty && value.GetArrayLength() == 0) {
            return false
        }
        let seen = HashSet[string](StringComparer.Ordinal)
        for item in value.EnumerateArray() {
            if item.ValueKind != JsonValueKind.String || (typesOnly && !IsType(item)) ||
               (!allowEmpty && string.IsNullOrWhiteSpace(item.GetString())) || !seen.Add(item.GetString()!!) {
                return false
            }
        }
        return true
    }

    internal func CheckAnnotations(node JsonElement, path string, experimentalApi JsonElement?) {
        if node.TryGetProperty("x-feature", out let feature) {
            features["$path/x-feature"] = if feature.ValueKind == JsonValueKind.String { feature.GetString()!! } else { "" }
        }
        if node.TryGetProperty("x-secret", out let secret) && !IsBoolean(secret) {
            errors.Add("SG019 $path/x-secret: expected a boolean.")
        }
        if node.TryGetProperty("x-extensible-enum", out let values) && !StringList(values, false, false) {
            errors.Add("SG020 $path/x-extensible-enum: expected a non-empty array of unique non-empty strings.")
        }
        if node.TryGetProperty("deprecated", out let deprecated) && !IsBoolean(deprecated) {
            errors.Add("SG021 $path/deprecated: expected a boolean.")
        }
        if node.TryGetProperty("x-stability", out let stability) {
            if stability.ValueKind != JsonValueKind.String || (stability.GetString() != "stable" && stability.GetString() != "experimental") {
                errors.Add("SG022 $path/x-stability: expected 'stable' or 'experimental'.")
            } else if experimentalApi != nil && stability.GetString() == "stable" {
                errors.Add("SG023 $path/x-stability: experimental leaves cannot declare stable members.")
            }
        }
    }

    private func CheckExperimentalReference(root JsonElement, pointer string, path string) {
        if !experimentalRefs.Add(pointer) {
            return
        }
        if let target = ApiShape.Resolve(root, pointer) {
            Check(target, "$path -> $pointer", root)
        }
    }

    // A schema can reference an experimental namespace introduced by a later API leaf.
    internal func CheckFeatures() {
        for path, feature in features {
            if !KnownFeatures.Contains(feature) {
                errors.Add("SG016 $path: unknown feature '$feature'.")
            }
        }
    }
}
