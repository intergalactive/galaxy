package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Linq
import System.Text.Json

internal enum ProfileKeyword { Map, Ignored, Single, List, Either, Unknown }

internal shared class GenerationProfile {
    private const WriterPath string = "/definitions/SessionEventWriterEnvelope"
    private let WriterAssertions JsonElement = AssertionShape(JsonElement.Parse(
        "{\"type\":\"object\",\"required\":[\"type\",\"data\",\"id\",\"timestamp\",\"parentId\"]," +
        "\"properties\":{" +
        "\"type\":{\"type\":\"string\",\"minLength\":1}," +
        "\"data\":{\"type\":\"object\"},\"ephemeral\":{\"type\":\"boolean\"},\"agentId\":{\"type\":\"string\"}," +
        "\"id\":{\"type\":\"string\",\"pattern\":\"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$$\"}," +
        "\"timestamp\":{\"type\":\"string\",\"format\":\"date-time\",\"pattern\":\"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\\\.[0-9]{3}Z$$\"}," +
        "\"parentId\":{\"type\":[\"string\",\"null\"],\"pattern\":\"^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$$\"}," +
        "\"checkpoint\":{\"type\":\"boolean\"}}," +
        "\"propertyNames\":{\"not\":{\"enum\":[\"galaxyArchive\",\"galaxyTranscript\",\"galaxyTrajectory\"]}}}"))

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
                schemaSites.Add((node, file, path))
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
            if file == "session-events.schema.json" {
                if path == WriterPath {
                    if let mismatch = AssertionDifference(WriterAssertions, AssertionShape(node), path) {
                        return "SG028 $file#$mismatch: assertions must match the canonical event writer schema."
                    }
                    continue
                }
                if path.StartsWith("$WriterPath/", StringComparison.Ordinal) {
                    continue
                }
            }
            if let error = CheckForm(node, file, path) {
                return error
            }
        }
        for (root, path) in inputs.References.ContractRoots {
            if path.EndsWith("/params", StringComparison.Ordinal) && AllowsNull(inputs.References, root, nil) {
                return "SG028 $path/type: nullable RPC parameters are unsupported in the interim contract generation profile (#43)."
            }
        }
        return nil
    }

    private func Unsupported(file string, path string, keyword string) string ->
        "SG028 $file#$path: '$keyword' is unsupported in the interim contract generation profile (#43)."

    private func CheckForm(node JsonElement, file string, path string) string? {
        if SchemaRules.IsBoolean(node) {
            if node.ValueKind == JsonValueKind.True && file == "session-events.schema.json" &&
               path.StartsWith("/definitions/", StringComparison.Ordinal) &&
               path.EndsWith("/additionalProperties", StringComparison.Ordinal) {
                return nil
            }
            return Unsupported(file, path, "boolean schema")
        }
        let objectOnly = DeclaresObjectShape(Field(node, "type"))
        for field in node.EnumerateObject() {
            let key = field.Name
            let here = "$path/${SchemaRules.Escape(key)}"
            let value = field.Value
            if path == "" {
                if (key == "$$schema" && value.ValueKind == JsonValueKind.String &&
                    value.GetString() == "https://json-schema.org/draft/2019-09/schema") ||
                   (file == "api.schema.json" && (key is "server" or "session" or "clientSession" or "clientGlobal")) {
                    continue
                }
            }
            if IsAllowedAnnotation(field) {
                continue
            }
            if IsObjectApplicator(key) && !objectOnly {
                return Unsupported(file, here, key)
            }
            let eventDefinition = file == "session-events.schema.json" && path.StartsWith("/definitions/", StringComparison.Ordinal)
            let allowed = switch key {
                case "type": IsType(value)
                case "properties" or "definitions": IsSchemaMap(value)
                case "required": IsStringList(value)
                case "minLength": value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out let size) && size >= 0
                case "format": value.ValueKind == JsonValueKind.String &&
                               value.GetString() is "date-time" or "uuid"
                default: eventDefinition && IsEventKeyword(key, value, path)
            }
            if !allowed {
                return Unsupported(file, here, key)
            }
            if key == "properties" && value.TryGetProperty("sessionId", out let sessionId) &&
               Field(sessionId, "type").ValueKind == JsonValueKind.Undefined {
                return "SG028 $file#$here/sessionId: 'sessionId' must declare a type in the interim contract generation profile (#43)."
            }
        }
        return nil
    }

    private func IsEventKeyword(key string, value JsonElement, path string) bool {
        return switch key {
            case "$$ref": path.IndexOf('/', "/definitions/".Length) >= 0 && Pointer(value) != nil
            case "oneOf" or "anyOf": value.ValueKind == JsonValueKind.Array && value.GetArrayLength() > 0 &&
                value.EnumerateArray().All(arm -> arm.ValueKind == JsonValueKind.Object &&
                    (arm.GetPropertyCount() == 1 && Pointer(Field(arm, "$$ref")) != nil ||
                     key == "anyOf" && arm.GetPropertyCount() == 1 && Text(arm, "type") == "null"))
            case "const": value.ValueKind is JsonValueKind.String or JsonValueKind.True or JsonValueKind.False
            case "enum": value.ValueKind == JsonValueKind.Array && value.GetArrayLength() > 0 &&
                value.EnumerateArray().All(member -> member.ValueKind is JsonValueKind.String or JsonValueKind.Null)
            case "items": value.ValueKind == JsonValueKind.Object
            case "maxLength": value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out let size) && size >= 0
            case "additionalProperties": value.ValueKind is JsonValueKind.Object or JsonValueKind.True
            case "stability" or "x-stability": value.ValueKind == JsonValueKind.String && value.GetString() is "stable" or "experimental"
            case "visibility": value.ValueKind == JsonValueKind.String && value.GetString() is "internal" or "public"
            case "x-type": value.ValueKind == JsonValueKind.String && value.GetString() is "decimal" or "int64" or "uint64"
            case "x-extensible-enum": IsStringList(value)
            default: false
        }
    }

    private func IsSchema(value JsonElement) bool ->
        value.ValueKind == JsonValueKind.Object || SchemaRules.IsBoolean(value)

    private func IsAllowedAnnotation(field JsonProperty) bool {
        let value = field.Value
        return switch field.Name {
            case "title" or "description": value.ValueKind == JsonValueKind.String
            case "deprecated": SchemaRules.IsBoolean(value)
            case "x-deprecated-since": IsDeprecationDate(value)
            case "x-replaced-by": value.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(value.GetString())
            default: false
        }
    }

    private func AssertionShape(node JsonElement) JsonElement {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream)
        WriteAssertions(writer, node)
        writer.Flush()
        return JsonElement.Parse(stream.ToArray())
    }

    private func WriteAssertions(writer Utf8JsonWriter, node JsonElement) {
        if node.ValueKind != JsonValueKind.Object {
            node.WriteTo(writer)
            return
        }
        writer.WriteStartObject()
        for field in node.EnumerateObject() {
            if IsAllowedAnnotation(field) {
                continue
            }
            writer.WritePropertyName(field.Name)
            if field.Name == "properties" && field.Value.ValueKind == JsonValueKind.Object {
                writer.WriteStartObject()
                for member in field.Value.EnumerateObject() {
                    writer.WritePropertyName(member.Name)
                    WriteAssertions(writer, member.Value)
                }
                writer.WriteEndObject()
            } else if field.Name is "propertyNames" or "not" {
                WriteAssertions(writer, field.Value)
            } else if (field.Name is "required" or "enum" or "type") && IsStringList(field.Value) {
                writer.WriteStartArray()
                for value in field.Value.EnumerateArray().Select(item -> item.GetString()!!).Order(StringComparer.Ordinal) {
                    writer.WriteStringValue(value)
                }
                writer.WriteEndArray()
            } else {
                field.Value.WriteTo(writer)
            }
        }
        writer.WriteEndObject()
    }

    private func AssertionDifference(expected JsonElement, actual JsonElement, path string) string? {
        if JsonElement.DeepEquals(expected, actual) {
            return nil
        }
        if expected.ValueKind == JsonValueKind.Object && actual.ValueKind == JsonValueKind.Object {
            for entry in actual.EnumerateObject() {
                let here = "$path/${SchemaRules.Escape(entry.Name)}"
                if !expected.TryGetProperty(entry.Name, out let value) {
                    return here
                }
                if let mismatch = AssertionDifference(value, entry.Value, here) {
                    return mismatch
                }
            }
            for entry in expected.EnumerateObject() {
                if !actual.TryGetProperty(entry.Name, out _) {
                    return "$path/${SchemaRules.Escape(entry.Name)}"
                }
            }
        }
        return path
    }

    internal func IsDeprecationDate(value JsonElement) bool ->
        value.ValueKind == JsonValueKind.String &&
        DateOnly.TryParseExact(value.GetString(), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _)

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

    private func DeclaresObjectShape(type JsonElement) bool {
        if type.ValueKind == JsonValueKind.String {
            return type.GetString() == "object"
        }
        if type.ValueKind != JsonValueKind.Array {
            return false
        }
        var objects = 0
        var nulls = 0
        for name in type.EnumerateArray() {
            if name.ValueKind != JsonValueKind.String {
                return false
            }
            if name.GetString() == "object" {
                objects++
            } else if name.GetString() == "null" {
                nulls++
            } else {
                return false
            }
        }
        return objects == 1 && nulls <= 1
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
