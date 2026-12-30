package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Runtime.InteropServices
import System.Text.Json

internal data class ExternalToolDefinitions(Wire JsonElement, Tools ImmutableArray[SessionTool], Warnings ImmutableArray[string]) {
    shared {
        internal func Read(options JsonElement, required bool = false) ExternalToolDefinitions {
            if options.ValueKind != JsonValueKind.Object {
                throw SessionCreate.Invalid("External tool options must be an object.")
            }
            if !options.TryGetProperty("tools", out let tools) {
                if required { throw SessionCreate.Invalid("tools must be an array.") }
                return ExternalToolDefinitions(default(JsonElement), ImmutableArray[SessionTool].Empty, ImmutableArray[string].Empty)
            }
            if tools.ValueKind != JsonValueKind.Array { throw SessionCreate.Invalid("tools must be an array.") }
            let names = HashSet[string](StringComparer.Ordinal)
            let warnings = ImmutableArray.CreateBuilder[string]()
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4})
            writer.WriteStartArray()
            for tool in tools.EnumerateArray() {
                if tool.ValueKind != JsonValueKind.Object { throw SessionCreate.Invalid("tools entries must be objects.") }
                let name = SessionCreate.Text(tool, "name")
                if name == nil || !SessionId.IsValid(name) {
                    throw SessionCreate.Invalid("External tool name must be non-empty and contain only ASCII letters, digits, '_' or '-'.")
                }
                if !names.Add(name) { throw SessionCreate.Invalid("Duplicate external tool name '$name'.") }
                let overrides = OverridesBuiltin(tool)
                if !overrides && name is ("tool_search_tool" or "run_program") {
                    throw SessionCreate.Invalid("External tool name '$name' is reserved.")
                }
                if let invalid = InvalidField(tool) {
                    warnings.Add("External tool '$name' was dropped: $invalid.")
                    continue
                }
                if tool.TryGetProperty("parameters", out let parameters) &&
                    (parameters.ValueKind != JsonValueKind.Object || HasReference(parameters) ||
                        (SessionCreate.Text(parameters, "type") != "object" && !IsStringPatch(name, overrides, parameters))) {
                    warnings.Add("External tool '$name' was dropped: parameters must be an object schema without references (a string schema is permitted for an apply_patch override).")
                    continue
                }
                writer.WriteStartObject()
                for field in []string{"name", "description", "title", "isTerminal", "idempotent", "defer",
                                      "skipPermission", "overridesBuiltInTool", "hasHandler", "metadata"} {
                    if tool.TryGetProperty(field, out let value) && (field != "metadata" || value.ValueKind == JsonValueKind.Object) {
                        writer.WritePropertyName(field)
                        writer.WriteRawValue(JsonMarshal.GetRawUtf8Value(value), skipInputValidation: true)
                    }
                }
                if overrides && !tool.TryGetProperty("defer", out _) { writer.WriteString("defer", "never") }
                if parameters.ValueKind != JsonValueKind.Undefined {
                    writer.WritePropertyName("parameters")
                    writer.WriteRawValue(parameters.GetRawText(), skipInputValidation: true)
                }
                if tool.TryGetProperty("namespace", out let ns) {
                    let group = if ns.ValueKind == JsonValueKind.Object { SessionCreate.Text(ns, "name") } else { nil }
                    if group == nil || group.Length > 64 || !SessionId.IsValid(group) ||
                        (ns.TryGetProperty("description", out let text) && text.ValueKind != JsonValueKind.String) {
                        warnings.Add("External tool '$name' has an invalid namespace and will be offered without one.")
                    } else {
                        writer.WriteStartObject("namespace")
                        writer.WriteString("name", group)
                        writer.WriteString("description", SessionCreate.Text(ns, "description") ?? "Tools in the $group namespace.")
                        writer.WriteEndObject()
                    }
                }
                writer.WriteEndObject()
            }
            writer.WriteEndArray()
            writer.Flush()
            let wire = JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4})
            return ExternalToolDefinitions(wire, SessionToolComposition.External(wire), warnings.ToImmutable())
        }

        internal func ValidateClashes(external ImmutableArray[SessionTool], offered ImmutableArray[SessionTool]) {
            let names = HashSet[string](offered.Where(tool -> tool.Source == SessionToolSource.Builtin).Select(tool -> tool.Name),
                StringComparer.Ordinal)
            for tool in external {
                if !tool.OverridesBuiltin && names.Contains(tool.Name) {
                    throw SessionCreate.Invalid(InterfaceStrings.Format("SX-023", []StringSlot{StringSlot("name value", tool.Name)}))
                }
            }
        }

        internal func WireFor(tools ImmutableArray[SessionTool]) JsonElement {
            if tools.IsEmpty { return default(JsonElement) }
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4})
            writer.WriteStartArray()
            for tool in tools {
                if let metadata = tool.ExternalMetadata {
                    writer.WriteRawValue(JsonMarshal.GetRawUtf8Value(metadata), skipInputValidation: true)
                }
            }
            writer.WriteEndArray()
            writer.Flush()
            return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4})
        }

        internal func OverridesBuiltin(tool JsonElement) bool ->
            tool.TryGetProperty("overridesBuiltInTool", out let flag) && flag.ValueKind == JsonValueKind.True

        internal func IsStringPatch(name string, overrides bool, schema JsonElement) bool ->
            name == "apply_patch" && overrides && SessionCreate.Text(schema, "type") == "string"

        private func InvalidField(tool JsonElement) string? {
            if SessionCreate.Text(tool, "description") == nil { return "description must be a string" }
            if tool.TryGetProperty("title", out let title) && title.ValueKind != JsonValueKind.String {
                return "title must be a string"
            }
            for flag in []string{"isTerminal", "idempotent", "skipPermission", "overridesBuiltInTool", "hasHandler"} {
                if tool.TryGetProperty(flag, out let value) && value.ValueKind is not (JsonValueKind.True or JsonValueKind.False) {
                    return "$flag must be a boolean"
                }
            }
            if tool.TryGetProperty("defer", out _) && SessionCreate.Text(tool, "defer") is not ("auto" or "never") {
                return "defer must be 'auto' or 'never'"
            }
            return nil
        }

        private func HasReference(value JsonElement) bool {
            if value.ValueKind == JsonValueKind.Object {
                for property in value.EnumerateObject() {
                    if IsReferenceKeyword(property) || HasReference(property.Value) { return true }
                }
            } else if value.ValueKind == JsonValueKind.Array {
                for item in value.EnumerateArray() {
                    if HasReference(item) { return true }
                }
            }
            return false
        }

        private func IsReferenceKeyword(property JsonProperty) bool {
            try {
                return property.NameEquals("$$ref") || property.NameEquals("$$dynamicRef") || property.NameEquals("$$recursiveRef")
            } catch (InvalidOperationException) {
                // A name with an escaped lone surrogate cannot be a reference keyword.
                return false
            }
        }
    }
}
