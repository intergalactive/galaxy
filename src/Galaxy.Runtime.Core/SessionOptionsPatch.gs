package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import System
import System.Buffers
import System.Collections.Immutable
import System.Text.Json

@Flags
internal enum SessionOptionEffects {
    None = 0, Model = 1, Reasoning = 2, ContextTier = 4, ModelCapabilities = 8, Cwd = 16,
    Citations = 32, Shell = 64, InlineBinary = 128, Capabilities = 256, ToolDefinitions = 512
}

internal enum SessionOptionApplyMode { Assign, AssignPresent, CoalesceUndefined, BoolNotFalse }

internal data class SessionOptionField(Name string, Effect SessionOptionEffects = SessionOptionEffects.None,
    Mode SessionOptionApplyMode = SessionOptionApplyMode.Assign, Default JsonElement = default(JsonElement))

internal data class SessionOptionPlan(Values ImmutableDictionary[string, JsonElement],
                                     Changes ImmutableDictionary[string, JsonElement], Effects SessionOptionEffects) {
    internal func Has(effect SessionOptionEffects) bool -> (Effects & effect) != SessionOptionEffects.None

    internal func ChangedOptions() JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        writer.WriteStartObject()
        for field in Changes {
            if field.Value.ValueKind != JsonValueKind.Undefined {
                writer.WritePropertyName(field.Key)
                writer.WriteRawValue(field.Value.GetRawText(), skipInputValidation: true)
            }
        }
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
    }
}

internal sealed class SessionOptionsPatch(present ImmutableHashSet[string], defined ImmutableDictionary[string, JsonElement]) {
    private func Value(field SessionOptionField, previous JsonElement) JsonElement {
        let isDefined = defined.TryGetValue(field.Name, out let value)
        return switch field.Mode {
            case SessionOptionApplyMode.Assign: if isDefined { value } else { previous }
            case SessionOptionApplyMode.AssignPresent: if present.Contains(field.Name) { value } else { previous }
            case SessionOptionApplyMode.CoalesceUndefined: if value.ValueKind == JsonValueKind.Undefined { previous } else { value }
            case SessionOptionApplyMode.BoolNotFalse:
                if present.Contains(field.Name) { if value.ValueKind == JsonValueKind.False { disabled } else { enabled } }
                else { previous }
        }
    }

    internal func Plan(current ImmutableDictionary[string, JsonElement]) SessionOptionPlan {
        let values = current.ToBuilder()
        let changes = Empty.ToBuilder()
        var effects = SessionOptionEffects.None
        for field in Fields {
            let previous = if current.TryGetValue(field.Name, out let value) { value } else { field.Default }
            let next = Value(field, previous)
            if OpaqueJsonEquality.Same(previous, next) { continue }
            changes[field.Name] = next
            if next.ValueKind == JsonValueKind.Undefined { let _ = values.Remove(field.Name) }
            else { values[field.Name] = next.Clone() }
            effects |= field.Effect
        }
        return SessionOptionPlan(values.ToImmutable(), changes.ToImmutable(), effects)
    }

    shared {
        internal let Empty ImmutableDictionary[string, JsonElement] =
            ImmutableDictionary.Create[string, JsonElement](StringComparer.Ordinal)
        private let document JsonDocumentOptions = JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth}
        private let enabled JsonElement = JsonElement.Parse("true", document)
        private let disabled JsonElement = JsonElement.Parse("false", document)
        private let emptyArray JsonElement = JsonElement.Parse("[]", document)
        private let jsonNull JsonElement = JsonElement.Parse("null", document)
        private let noShellProfile JsonElement = JsonElement.Parse("\"none\"", document)
        private let defaultTier JsonElement = JsonElement.Parse("\"default\"", document)

        private let Fields []SessionOptionField = []SessionOptionField{
            SessionOptionField("model", SessionOptionEffects.Model),
            SessionOptionField("reasoningEffort", SessionOptionEffects.Reasoning, SessionOptionApplyMode.AssignPresent, jsonNull),
            SessionOptionField("reasoningSummary", SessionOptionEffects.Reasoning),
            SessionOptionField("verbosity", SessionOptionEffects.Reasoning),
            SessionOptionField("contextTier", SessionOptionEffects.ContextTier, Default: defaultTier),
            SessionOptionField("modelCapabilities", SessionOptionEffects.ModelCapabilities, Default: jsonNull),
            SessionOptionField("workingDirectory", SessionOptionEffects.Cwd),
            SessionOptionField("additionalDirectories"),
            SessionOptionField("availableTools", SessionOptionEffects.ToolDefinitions, Default: emptyArray),
            SessionOptionField("excludedTools", SessionOptionEffects.ToolDefinitions, Default: emptyArray),
            SessionOptionField("requestedTools", SessionOptionEffects.ToolDefinitions),
            SessionOptionField("tools", SessionOptionEffects.ToolDefinitions, Default: emptyArray),
            SessionOptionField("includedBuiltinAgents", Default: emptyArray),
            SessionOptionField("excludedBuiltinAgents", Default: emptyArray),
            SessionOptionField("skipCustomInstructions", Mode: SessionOptionApplyMode.BoolNotFalse, Default: enabled),
            SessionOptionField("coauthor", Mode: SessionOptionApplyMode.AssignPresent, Default: jsonNull),
            SessionOptionField("manageScheduleEnabled", Default: disabled),
            SessionOptionField("enableCitations", SessionOptionEffects.Citations, Default: disabled),
            SessionOptionField("maxInlineBinaryBytes", SessionOptionEffects.InlineBinary, SessionOptionApplyMode.CoalesceUndefined),
            SessionOptionField("sessionCapabilities", SessionOptionEffects.Capabilities | SessionOptionEffects.ToolDefinitions),
            SessionOptionField("shellInitProfile", SessionOptionEffects.Shell, Default: noShellProfile),
            SessionOptionField("shellProcessFlags", SessionOptionEffects.Shell, SessionOptionApplyMode.CoalesceUndefined),
            SessionOptionField("shellToolProcessFlags", SessionOptionEffects.Shell, SessionOptionApplyMode.CoalesceUndefined),
            SessionOptionField("secretEnvVarNames", SessionOptionEffects.Shell, Default: emptyArray),
            SessionOptionField("logInteractiveShells", SessionOptionEffects.Shell, Default: disabled)
        }

        internal func Read(options JsonElement, cwd string? = nil,
                           tools JsonElement = default(JsonElement)) SessionOptionsPatch {
            let present = ImmutableHashSet.CreateBuilder[string](StringComparer.Ordinal)
            let defined = Empty.ToBuilder()
            if options.ValueKind == JsonValueKind.Object {
                for field in Fields {
                    if options.TryGetProperty(field.Name, out let value) {
                        let _ = present.Add(field.Name)
                        defined[field.Name] = if field.Name == "workingDirectory" && cwd != nil { Text(cwd) }
                            else if field.Name == "tools" && tools.ValueKind != JsonValueKind.Undefined { tools }
                            else { value }
                    }
                }
            }
            return SessionOptionsPatch(present.ToImmutable(), defined.ToImmutable())
        }

        internal func Directory(cwd string) SessionOptionsPatch ->
            SessionOptionsPatch(ImmutableHashSet.Create("workingDirectory"), Empty.Add("workingDirectory", Text(cwd)))

        internal func Text(value string) JsonElement ->
            JsonElement.Parse(System.Text.Json.Nodes.JsonValue.Create(value).ToJsonString(), document)
    }
}
