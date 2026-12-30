package Galaxy.Sdk

import System
import System.Collections.Generic
import System.Text.Json
import System.Text.RegularExpressions

// Checks a structured-output response against the schema the SDK generated for the result type (16 §9.2). It covers
// the keywords that schema generation emits: local references, types, enums, constants, object, array, string and
// number constraints, and the combinators. Annotations such as format and description are not assertions.
internal class SdkJsonSchemaValidator {
    private const MaxDepth int32 = 256
    private let root JsonElement
    private let problems List[string] = List[string]()

    private init(root JsonElement) {
        this.root = root
    }

    shared {
        // Returns every problem in document order; an empty list means the value conforms.
        internal func Validate(schema JsonElement, value JsonElement) List[string] {
            let validator = SdkJsonSchemaValidator(schema)
            let _ = value
            return validator.problems
        }
    }

    private func Check(schema JsonElement, value JsonElement, path string, depth int32) {
        if schema.ValueKind == JsonValueKind.False {
            Add(path, "no value is allowed here")
            return
        }
        if schema.ValueKind != JsonValueKind.Object { return }
        if depth > MaxDepth {
            Add(path, "the schema nests too deeply")
            return
        }
        if let reference = Keyword(schema, "$$ref") {
            guard let target = Resolve(reference) else {
                Add(path, "the schema reference cannot be resolved")
                return
            }
            Check(target, value, path, depth + 1)
        }
        if let types = Keyword(schema, "type") {
            if !MatchesType(types, value) {
                Add(path, "expected ${Describe(types)} but found ${Kind(value)}")
                return
            }
        }
        if let constant = Keyword(schema, "const") {
            if !JsonEquals(constant, value) { Add(path, "expected the value ${constant.GetRawText()}") }
        }
        if let allowed = Keyword(schema, "enum") {
            if allowed.ValueKind == JsonValueKind.Array && !Contains(allowed, value) {
                Add(path, "${value.GetRawText()} is not one of ${allowed.GetRawText()}")
            }
        }
        switch value.ValueKind {
            case JsonValueKind.Object { CheckObject(schema, value, path, depth) }
            case JsonValueKind.Array { CheckArray(schema, value, path, depth) }
            case JsonValueKind.String { CheckString(schema, value.GetString()!!, path) }
            case JsonValueKind.Number { CheckNumber(schema, value, path) }
            default { }
        }
        CheckCombinators(schema, value, path, depth)
    }

    private func CheckObject(schema JsonElement, value JsonElement, path string, depth int32) {
        let properties = Keyword(schema, "properties")
        if let required = Keyword(schema, "required") {
            if required.ValueKind == JsonValueKind.Array {
                for name in required.EnumerateArray() {
                    if name.ValueKind != JsonValueKind.String { continue }
                    let key = name.GetString()!!
                    if !value.TryGetProperty(key, out _) { Add(path, "the required property \"$key\" is missing") }
                }
            }
        }
        let additional = Keyword(schema, "additionalProperties")
        for property in value.EnumerateObject() {
            let child = path + "/" + Escape(property.Name)
            var declared = false
            if let known = properties {
                if known.ValueKind == JsonValueKind.Object && known.TryGetProperty(property.Name, out let propertySchema) {
                    declared = true
                    Check(propertySchema, property.Value, child, depth + 1)
                }
            }
            if declared { continue }
            if let extra = additional {
                if extra.ValueKind == JsonValueKind.False {
                    Add(child, "the property is not allowed")
                } else {
                    Check(extra, property.Value, child, depth + 1)
                }
            }
        }
        if let minimum = Count(schema, "minProperties") {
            if Members(value) < minimum { Add(path, "expected at least $minimum properties") }
        }
        if let maximum = Count(schema, "maxProperties") {
            if Members(value) > maximum { Add(path, "expected at most $maximum properties") }
        }
    }

    private func CheckArray(schema JsonElement, value JsonElement, path string, depth int32) {
        let length = value.GetArrayLength()
        if let items = Keyword(schema, "items") {
            var index = 0
            for item in value.EnumerateArray() {
                Check(items, item, path + "/" + index.ToString(), depth + 1)
                index++
            }
        }
        if let minimum = Count(schema, "minItems") {
            if length < minimum { Add(path, "expected at least $minimum items") }
        }
        if let maximum = Count(schema, "maxItems") {
            if length > maximum { Add(path, "expected at most $maximum items") }
        }
        if let unique = Keyword(schema, "uniqueItems") {
            if unique.ValueKind == JsonValueKind.True && HasDuplicates(value) { Add(path, "the items are not unique") }
        }
    }

    private func CheckString(schema JsonElement, text string, path string) {
        let length = CodePoints(text)
        if let minimum = Count(schema, "minLength") {
            if length < minimum { Add(path, "expected at least $minimum characters") }
        }
        if let maximum = Count(schema, "maxLength") {
            if length > maximum { Add(path, "expected at most $maximum characters") }
        }
        if let pattern = Keyword(schema, "pattern") {
            if pattern.ValueKind == JsonValueKind.String {
                let expression = pattern.GetString()!!
                var matched = false
                try {
                    matched = Regex.IsMatch(text, expression, RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1))
                } catch (ArgumentException) {
                    Add(path, "the schema pattern is not a valid regular expression")
                    return
                } catch (RegexMatchTimeoutException) {
                    Add(path, "the pattern could not be checked in time")
                    return
                }
                if !matched { Add(path, "the value does not match the pattern $expression") }
            }
        }
    }

    private func CheckNumber(schema JsonElement, value JsonElement, path string) {
        let number = value.GetDouble()
        if let minimum = Number(schema, "minimum") {
            if number < minimum { Add(path, "expected at least ${Format(minimum)}") }
        }
        if let maximum = Number(schema, "maximum") {
            if number > maximum { Add(path, "expected at most ${Format(maximum)}") }
        }
        if let minimum = Number(schema, "exclusiveMinimum") {
            if number <= minimum { Add(path, "expected more than ${Format(minimum)}") }
        }
        if let maximum = Number(schema, "exclusiveMaximum") {
            if number >= maximum { Add(path, "expected less than ${Format(maximum)}") }
        }
        if let divisor = Number(schema, "multipleOf") {
            if divisor > 0.0 {
                let quotient = number / divisor
                if Math.Abs(quotient - Math.Round(quotient)) > 1e-9 { Add(path, "expected a multiple of ${Format(divisor)}") }
            }
        }
    }

    private func CheckCombinators(schema JsonElement, value JsonElement, path string, depth int32) {
        if let all = Keyword(schema, "allOf") {
            if all.ValueKind == JsonValueKind.Array {
                for branch in all.EnumerateArray() { Check(branch, value, path, depth + 1) }
            }
        }
        if let any = Keyword(schema, "anyOf") {
            if any.ValueKind == JsonValueKind.Array && Matching(any, value, path, depth) == 0 {
                Add(path, "the value matches none of the allowed schemas")
            }
        }
        if let one = Keyword(schema, "oneOf") {
            if one.ValueKind == JsonValueKind.Array {
                let matches = Matching(one, value, path, depth)
                if matches != 1 { Add(path, "the value matches $matches of the schemas instead of exactly one") }
            }
        }
        if let excluded = Keyword(schema, "not") {
            if Conforms(excluded, value, path, depth) { Add(path, "the value matches a schema it must not match") }
        }
    }

    private func Matching(branches JsonElement, value JsonElement, path string, depth int32) int32 {
        var matches = 0
        for branch in branches.EnumerateArray() {
            if Conforms(branch, value, path, depth) { matches++ }
        }
        return matches
    }

    private func Conforms(schema JsonElement, value JsonElement, path string, depth int32) bool {
        let probe = SdkJsonSchemaValidator(root)
        probe.Check(schema, value, path, depth + 1)
        return probe.problems.Count == 0
    }

    // Only references into this schema are followed: "#" and JSON pointers below it.
    private func Resolve(reference JsonElement) JsonElement? {
        if reference.ValueKind != JsonValueKind.String { return nil }
        let pointer = reference.GetString()!!
        if pointer == "#" { return root }
        if !pointer.StartsWith("#/", StringComparison.Ordinal) { return nil }
        var current = root
        for raw in pointer.Substring(2).Split('/') {
            let segment = Uri.UnescapeDataString(raw).Replace("~1", "/").Replace("~0", "~")
            if current.ValueKind == JsonValueKind.Object {
                if current.TryGetProperty(segment, out let next) { current = next } else { return nil }
            } else if current.ValueKind == JsonValueKind.Array {
                if int32.TryParse(segment, out let index) && index >= 0 && index < current.GetArrayLength() {
                    current = current[index]
                } else {
                    return nil
                }
            } else {
                return nil
            }
        }
        return current
    }

    private func Add(path string, problem string) {
        problems.Add("$path: $problem")
    }

    private func Keyword(schema JsonElement, name string) JsonElement? ->
        if schema.TryGetProperty(name, out let value) { value } else { nil }

    private func Count(schema JsonElement, name string) int64? {
        guard let value = Keyword(schema, name) else { return nil }
        if value.ValueKind != JsonValueKind.Number { return nil }
        return if value.TryGetInt64(out let count) { count } else { nil }
    }

    private func Number(schema JsonElement, name string) float64? {
        guard let value = Keyword(schema, name) else { return nil }
        return if value.ValueKind == JsonValueKind.Number { value.GetDouble() } else { nil }
    }

    private func Members(value JsonElement) int64 {
        var count = 0L
        for member in value.EnumerateObject() { count++ }
        return count
    }

    private func MatchesType(types JsonElement, value JsonElement) bool {
        if types.ValueKind == JsonValueKind.String { return IsType(types.GetString()!!, value) }
        if types.ValueKind != JsonValueKind.Array { return true }
        for type in types.EnumerateArray() {
            if type.ValueKind == JsonValueKind.String && IsType(type.GetString()!!, value) { return true }
        }
        return false
    }

    private func IsType(type string, value JsonElement) bool {
        return switch type {
            case "object": value.ValueKind == JsonValueKind.Object
            case "array": value.ValueKind == JsonValueKind.Array
            case "string": value.ValueKind == JsonValueKind.String
            case "number": value.ValueKind == JsonValueKind.Number
            case "integer": value.ValueKind == JsonValueKind.Number && IsInteger(value)
            case "boolean": value.ValueKind == JsonValueKind.True || value.ValueKind == JsonValueKind.False
            case "null": value.ValueKind == JsonValueKind.Null
            default: false
        }
    }

    private func IsInteger(value JsonElement) bool {
        if value.TryGetInt64(out _) { return true }
        if value.TryGetDecimal(out let exact) { return Decimal.Truncate(exact) == exact }
        let number = value.GetDouble()
        return !Double.IsInfinity(number) && Math.Floor(number) == number
    }

    private func Describe(types JsonElement) string {
        if types.ValueKind != JsonValueKind.Array { return types.ToString() }
        let names = List[string]()
        for type in types.EnumerateArray() { names.Add(type.ToString()) }
        return string.Join(" or ", names)
    }

    private func Kind(value JsonElement) string {
        return switch value.ValueKind {
            case JsonValueKind.Object: "object"
            case JsonValueKind.Array: "array"
            case JsonValueKind.String: "string"
            case JsonValueKind.Number: if IsInteger(value) { "integer" } else { "number" }
            case JsonValueKind.True or JsonValueKind.False: "boolean"
            case JsonValueKind.Null: "null"
            default: "undefined"
        }
    }

    private func Contains(allowed JsonElement, value JsonElement) bool {
        for candidate in allowed.EnumerateArray() {
            if JsonEquals(candidate, value) { return true }
        }
        return false
    }

    private func HasDuplicates(value JsonElement) bool {
        let items = List[JsonElement]()
        for item in value.EnumerateArray() {
            for seen in items {
                if JsonEquals(seen, item) { return true }
            }
            items.Add(item)
        }
        return false
    }

    // Structural equality: numbers compare by value and object members regardless of order.
    private func JsonEquals(left JsonElement, right JsonElement) bool {
        if left.ValueKind == JsonValueKind.Number && right.ValueKind == JsonValueKind.Number {
            if left.TryGetDecimal(out let a) && right.TryGetDecimal(out let b) { return a == b }
            return left.GetDouble() == right.GetDouble()
        }
        if left.ValueKind != right.ValueKind { return false }
        switch left.ValueKind {
            case JsonValueKind.String { return string.Equals(left.GetString(), right.GetString(), StringComparison.Ordinal) }
            case JsonValueKind.Array {
                if left.GetArrayLength() != right.GetArrayLength() { return false }
                for i in 0 ... left.GetArrayLength() {
                    if !JsonEquals(left[i], right[i]) { return false }
                }
                return true
            }
            case JsonValueKind.Object {
                if Members(left) != Members(right) { return false }
                for property in left.EnumerateObject() {
                    if right.TryGetProperty(property.Name, out let other) {
                        if !JsonEquals(property.Value, other) { return false }
                    } else {
                        return false
                    }
                }
                return true
            }
            default { return true }
        }
    }

    private func CodePoints(text string) int64 {
        var count = 0L
        var i = 0
        while i < text.Length {
            if Char.IsHighSurrogate(text[i]) && i + 1 < text.Length && Char.IsLowSurrogate(text[i + 1]) { i++ }
            i++
            count++
        }
        return count
    }

    private func Escape(name string) string -> name.Replace("~", "~0").Replace("/", "~1")

    private func Format(number float64) string -> number.ToString("R", System.Globalization.CultureInfo.InvariantCulture)
}
