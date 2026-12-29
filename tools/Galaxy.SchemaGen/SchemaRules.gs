package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.Text.Json
import System.Text.RegularExpressions

internal class SchemaRules {
    private let errors List[string]
    private let features List[(string, string)] = List[(string, string)]()
    private let indexContracts bool
    internal let Api ApiReferences
    internal let KnownFeatures HashSet[string] = HashSet[string](ProtocolV1.FeatureCatalog, StringComparer.Ordinal)

    internal init(errors List[string], references ApiReferences, indexContracts bool) {
        this.errors = errors
        this.indexContracts = indexContracts
        Api = references
    }

    shared {
        internal const Draft201909 string = "https://json-schema.org/draft/2019-09/schema"
        private let Anchor Regex = Regex("\\A[A-Za-z][-A-Za-z0-9.:_]*\\z", RegexOptions.NonBacktracking)

        internal func IsBoolean(value JsonElement) bool {
            return value.ValueKind == JsonValueKind.True || value.ValueKind == JsonValueKind.False
        }

        internal func Escape(name string) string -> name.Replace("~", "~0").Replace("/", "~1")
    }

    // Follow schema-valued keywords, not instance data (e.g. examples or properties named "deprecated").
    internal func Check(node JsonElement, path string, parent ApiPosition?) {
        var position ApiPosition? = nil
        if parent != nil && (IsBoolean(node) || node.ValueKind == JsonValueKind.Object) {
            position = Api.Register(node, path, parent, errors)
        }
        if IsBoolean(node) {
            return
        }
        if node.ValueKind != JsonValueKind.Object {
            errors.Add("SG003 $path: expected a schema object or boolean.")
            return
        }
        CheckAnnotations(node, path, false)
        for field in node.EnumerateObject() {
            let key = field.Name
            let value = field.Value
            let here = "$path/${Escape(key)}"
            let kind = value.ValueKind
            var valid = true
            if Api.ContractProfile && (key is "$$id" or "$$anchor" or "$$recursiveRef" or "$$recursiveAnchor") {
                errors.Add("SG026 $here: '$key' is not allowed in contract schemas.")
                continue
            }
            switch key {
                case "properties" or "patternProperties" or "definitions" or "$$defs" or "dependentSchemas" or
                     "dependencies" or "dependentRequired" or "$$vocabulary" {
                    valid = CheckMap(key, value, here, position)
                }
                case "callbacks" {
                    if indexContracts && position != nil && kind == JsonValueKind.Object {
                        // Codegen also reads the legacy params callback metadata map.
                        for item in value.EnumerateObject() {
                            if item.Value.ValueKind == JsonValueKind.Object {
                                Check(item.Value, "$here/${Escape(item.Name)}", position)
                            }
                        }
                    }
                }
                case "allOf" or "anyOf" or "oneOf" {
                    valid = CheckSchemaArray(value, here, position)
                }
                case "prefixItems" {
                    // Index tuple subschemas even when this newer keyword is used inside opaque wire data.
                    if kind == JsonValueKind.Array {
                        valid = CheckSchemaArray(value, here, position)
                    }
                }
                case "items" {
                    if kind == JsonValueKind.Array {
                        valid = CheckSchemaArray(value, here, position)
                    } else {
                        Check(value, here, position)
                    }
                }
                case "x-write-schema" {
                    if indexContracts { Check(value, here, position) }
                }
                case "additionalItems" or "additionalProperties" or "unevaluatedItems" or "unevaluatedProperties" or
                     "contains" or "propertyNames" or "not" or "if" or "then" or "else" or "contentSchema" {
                    Check(value, here, position)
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
                     "$$comment" {
                    valid = kind == JsonValueKind.String
                }
                case "$$schema" {
                    if kind != JsonValueKind.String || value.GetString() != Draft201909 {
                        errors.Add("SG002 $here: expected $Draft201909.")
                    }
                }
                case "$$id" or "$$ref" or "$$recursiveRef" {
                    valid = kind == JsonValueKind.String && UriReference.IsValid(value.GetString()!!)
                    if valid && key == "$$id" {
                        let text = value.GetString()!!
                        valid = !text.Contains('#') || text.EndsWith('#')
                    }
                }
                case "$$anchor" {
                    valid = kind == JsonValueKind.String && Anchor.IsMatch(value.GetString()!!)
                }
                case "readOnly" or "writeOnly" or "uniqueItems" or "$$recursiveAnchor" {
                    valid = IsBoolean(value)
                }
                case "minimum" or "maximum" or "exclusiveMinimum" or "exclusiveMaximum" {
                    valid = kind == JsonValueKind.Number
                }
                case "multipleOf" {
                    valid = kind == JsonValueKind.Number && ValidNumber(value.GetRawText(), false)
                }
                case "minLength" or "maxLength" or "minItems" or "maxItems" or "minContains" or "maxContains" or
                     "minProperties" or "maxProperties" {
                    valid = kind == JsonValueKind.Number && ValidNumber(value.GetRawText(), true)
                }
            }
            if !valid {
                errors.Add("SG003 $here: invalid draft 2019-09 '$key' value.")
            }
        }
    }

    // JSON syntax is already validated. Only the mantissa determines sign/zero;
    // an integer needs enough exponent and trailing zeroes to cancel its scale.
    private func ValidNumber(raw string, nonNegativeInteger bool) bool {
        let e = Math.Max(raw.IndexOf('e'), raw.IndexOf('E'))
        let mantissa = if e < 0 { raw } else { raw.Substring(0, e) }
        let digits = mantissa.TrimStart('-').Replace(".", "")
        let significant = digits.TrimEnd('0')
        if significant.Length == 0 {
            return nonNegativeInteger
        }
        if raw.StartsWith('-') {
            return false
        }
        if !nonNegativeInteger {
            return true
        }
        let dot = mantissa.IndexOf('.')
        let fraction = if dot < 0 { 0 } else { mantissa.Length - dot - 1 }
        let scale = fraction - (digits.Length - significant.Length)
        if e < 0 {
            return scale <= 0
        }
        if int32.TryParse(raw.Substring(e + 1), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out let exponent) {
            return exponent >= scale
        }
        // An overflowing exponent exceeds any scale representable by a string.
        return raw[e + 1] != '-'
    }

    private func CheckMap(key string, value JsonElement, path string, parent ApiPosition?) bool {
        if value.ValueKind != JsonValueKind.Object {
            return false
        }
        for item in value.EnumerateObject() {
            let here = "$path/${Escape(item.Name)}"
            if key == "$$vocabulary" {
                if !UriReference.IsUri(item.Name) {
                    errors.Add("SG003 $here: expected a URI vocabulary key with a scheme.")
                }
                if !IsBoolean(item.Value) {
                    errors.Add("SG003 $here: expected a boolean vocabulary flag.")
                }
            } else if key == "dependentRequired" || (key == "dependencies" && item.Value.ValueKind == JsonValueKind.Array) {
                if !StringList(item.Value, true, false) {
                    errors.Add("SG003 $here: expected an array of unique strings.")
                }
            } else {
                Check(item.Value, here, parent)
            }
        }
        return true
    }

    private func CheckSchemaArray(value JsonElement, path string, parent ApiPosition?) bool {
        if value.ValueKind != JsonValueKind.Array || value.GetArrayLength() == 0 {
            return false
        }
        var index = 0
        for item in value.EnumerateArray() {
            Check(item, "$path/$index", parent)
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

    internal func CheckAnnotations(node JsonElement, path string, experimental bool) {
        if node.TryGetProperty("x-feature", out let feature) {
            let name = if feature.ValueKind == JsonValueKind.String { feature.GetString()!! } else { "" }
            features.Add(("$path/x-feature", name))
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
            } else if experimental && stability.GetString() == "stable" {
                errors.Add("SG023 $path/x-stability: experimental leaves cannot declare stable members.")
            }
        }
    }

    // A schema can reference an experimental namespace introduced by a later API leaf.
    internal func CheckFeatures() {
        for (path, feature) in features {
            if !KnownFeatures.Contains(feature) {
                errors.Add("SG016 $path: unknown feature '$feature'.")
            }
        }
    }
}
