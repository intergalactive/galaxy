package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Text.Encodings.Web
import System.Text.Json
import System.Text.RegularExpressions

internal enum SendMode { Enqueue, Immediate, Interrupt }
internal enum SendAgentMode { Interactive, Plan, Autopilot, Shell }

internal data class SendTurnOptions(
    SessionId string, Mode SendMode, Prepend bool, AgentMode SendAgentMode?,
    RequestHeaders ImmutableDictionary[string, string]?, ResponseFormat JsonElement?, ReasoningEffort CatalogEffort?,
    Traceparent string?, Tracestate string?, ClientTurnId string?, Wait bool)

internal data class SendMessageOptions(Prompt string, DisplayPrompt string?, Attachments JsonElement?,
                                       RequiredTool string?, Source string?) {
    internal prop DisplayText string -> DisplayPrompt ?? Prompt
}

internal data class ValidatedSend(Message SendMessageOptions, Options SendTurnOptions, ParamsJson JsonElement)
internal data class ValidatedSendBatch(Messages ImmutableArray[SendMessageOptions], Options SendTurnOptions)

internal shared class SendRequests {
    private const MaxSchemaBytes int32 = 32 * 1024 * 1024
    private let sourcePattern Regex = Regex(
        "\\A(?:user|system|autopilot|autopilot-objective|recovery|(?:command|agent|automation)-[^\\r\\n]+|schedule-[0-9]+)\\z",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    private let messageFields []string = []string{"prompt", "displayPrompt", "attachments", "requiredTool", "source"}
    private let turnFields []string = []string{"sessionId", "mode", "prepend", "agentMode", "requestHeaders",
        "responseFormat", "reasoningEffort", "traceparent", "tracestate", "clientTurnId", "wait"}

    internal func ReadSingle(args JsonElement, owningHost bool = false) ValidatedSend {
        let message = ReadMessage(args)
        CheckFields(args, messageFields, turnFields, if owningHost { "actor" } else { nil })
        let actor = Field(args, "actor")
        if actor.ValueKind != JsonValueKind.Undefined {
            CheckFields(actor, []string{"id", "name", "kind"})
            if Text(actor, "id") == nil || Text(actor, "name") == nil || Text(actor, "kind") is not ("idp" or "guest") {
                throw Invalid("Invalid actor.")
            }
        }
        return ValidatedSend(message, ReadTurn(args), args.Clone())
    }

    internal func ReadBatch(args JsonElement) ValidatedSendBatch {
        CheckFields(args, turnFields, extra: "messages")
        let messages = Field(args, "messages")
        if messages.ValueKind != JsonValueKind.Array { throw Invalid("sendMessages requires an array 'messages'.") }
        let options = ReadTurn(args)
        let items = ImmutableArray.CreateBuilder[SendMessageOptions](messages.GetArrayLength())
        for item in messages.EnumerateArray() {
            let message = ReadMessage(item)
            CheckFields(item, messageFields)
            items.Add(message)
        }
        return ValidatedSendBatch(items.MoveToImmutable(), options)
    }

    private func ReadMessage(args JsonElement) SendMessageOptions {
        let prompt = Field(args, "prompt")
        if prompt.ValueKind != JsonValueKind.String {
            throw Invalid(InterfaceStrings.Format(StringKeys.S05_007))
        }
        let source = Text(args, "source")
        if source != nil && !sourcePattern.IsMatch(source) { throw Invalid("Invalid send source.") }
        let attachments = Field(args, "attachments")
        if attachments.ValueKind != JsonValueKind.Undefined {
            if attachments.ValueKind != JsonValueKind.Array { throw Invalid("attachments must be an array.") }
            if ContractValidation.HasDuplicateMembers(attachments) {
                throw Invalid("attachments must not contain duplicate object members.")
            }
            for item in attachments.EnumerateArray() {
                let kind = Text(item, "type")
                if kind == nil || !MessageAttachment.IsKnownType(kind) {
                    throw Invalid("attachments must have a supported type.")
                }
                try {
                    let attachment = ContractWire.Read(item, SessionEventsJsonContext.Default.MessageAttachment)
                    switch attachment {
                        case diff is MessageAttachmentGithubFileDiff { CheckComparisonSides(diff.Data.Base, diff.Data.Head) }
                        case comparison is MessageAttachmentGithubTreeComparison { CheckComparisonSides(comparison.Data.Base, comparison.Data.Head) }
                    }
                } catch (JsonException) {
                    throw Invalid("Invalid attachment fields.")
                }
            }
        }
        return SendMessageOptions(prompt.GetString()!!, Text(args, "displayPrompt"),
            if attachments.ValueKind == JsonValueKind.Undefined { nil } else { attachments.Clone() },
            Text(args, "requiredTool"), source)
    }

    private func CheckComparisonSides(baseSide JsonElement, headSide JsonElement) {
        // The codec preserves these opaque values; the schema still requires objects when they are present.
        let baseKind = baseSide.ValueKind
        let headKind = headSide.ValueKind
        if (baseKind != JsonValueKind.Undefined && baseKind != JsonValueKind.Object) ||
           (headKind != JsonValueKind.Undefined && headKind != JsonValueKind.Object) {
            throw Invalid("Invalid attachment fields.")
        }
    }

    private func ReadTurn(args JsonElement) SendTurnOptions {
        let sessionId = Text(args, "sessionId") ?? throw Invalid("send requires a string 'sessionId'.")
        let modeText = if Field(args, "mode").ValueKind == JsonValueKind.Null { "enqueue" } else { Text(args, "mode") ?? "enqueue" }
        let mode = switch modeText {
            case "enqueue": SendMode.Enqueue
            case "immediate": SendMode.Immediate
            case "interrupt": SendMode.Interrupt
            default: throw Unsupported("mode", modeText, "enqueue, immediate, interrupt")
        }
        let agentModeText = Text(args, "agentMode")
        let agentMode SendAgentMode? = switch agentModeText {
            case nil: nil
            case "interactive": SendAgentMode.Interactive
            case "plan": SendAgentMode.Plan
            case "autopilot": SendAgentMode.Autopilot
            case "shell": SendAgentMode.Shell
            default: throw Unsupported("agentMode", agentModeText ?? "", "interactive, plan, autopilot, shell")
        }
        let effortText = Text(args, "reasoningEffort")
        let effort = ReasoningPolicy.ParseEffort(effortText)
        if effortText != nil && effort == nil {
            throw Unsupported("reasoningEffort", effortText, "none, minimal, low, medium, high, xhigh, max")
        }
        return SendTurnOptions(sessionId, mode, Flag(args, "prepend"), agentMode, Headers(args),
            ResponseFormat(args, mode), effort, Text(args, "traceparent"), Text(args, "tracestate"),
            Text(args, "clientTurnId"), Flag(args, "wait"))
    }

    private func ResponseFormat(args JsonElement, mode SendMode) JsonElement? {
        let format = Field(args, "responseFormat")
        if format.ValueKind == JsonValueKind.Undefined { return nil }
        if mode != SendMode.Enqueue { throw Invalid("responseFormat requires enqueue mode.") }
        CheckFields(format, []string{"type", "jsonSchema"})
        let schema = Field(format, "jsonSchema")
        if Text(format, "type") != "json_schema" ||
            schema.ValueKind is not (JsonValueKind.Object or JsonValueKind.True or JsonValueKind.False) {
            throw Invalid("responseFormat requires type 'json_schema' and a JSON schema.")
        }
        using let writer = Utf8JsonWriter(Stream.Null, JsonWriterOptions { Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping })
        schema.WriteTo(writer)
        writer.Flush()
        if writer.BytesCommitted > MaxSchemaBytes { throw Invalid("responseFormat JSON schema exceeds 32 MiB.") }
        return format.Clone()
    }

    private func Headers(args JsonElement) ImmutableDictionary[string, string]? {
        let headers = Field(args, "requestHeaders")
        if headers.ValueKind == JsonValueKind.Undefined { return nil }
        if headers.ValueKind != JsonValueKind.Object { throw Invalid("requestHeaders must be an object.") }
        let result = ImmutableDictionary.CreateBuilder[string, string](StringComparer.Ordinal)
        for field in headers.EnumerateObject() {
            if field.Value.ValueKind != JsonValueKind.String || result.ContainsKey(field.Name) {
                throw Invalid("requestHeaders must have unique names and string values.")
            }
            result.Add(field.Name, field.Value.GetString()!!)
        }
        return result.ToImmutable()
    }

    private func CheckFields(args JsonElement, names []string, also ([]string)? = nil, extra string? = nil) {
        if args.ValueKind != JsonValueKind.Object { throw Invalid("Send parameters must be an object.") }
        let seen = HashSet[string](StringComparer.Ordinal)
        for field in args.EnumerateObject() {
            let name = field.Name
            if !seen.Add(name) { throw Invalid("Duplicate send field '$name'.") }
            if name != extra && Array.IndexOf(names, name) < 0 && (also == nil || Array.IndexOf(also, name) < 0) {
                throw Invalid("Unknown send field '$name'.")
            }
        }
    }

    private func Field(args JsonElement, name string) JsonElement ->
        if args.ValueKind == JsonValueKind.Object && args.TryGetProperty(name, out let field) { field }
        else { default(JsonElement) }

    private func Text(args JsonElement, name string) string? {
        let field = Field(args, name)
        if field.ValueKind == JsonValueKind.Undefined { return nil }
        if field.ValueKind != JsonValueKind.String { throw Invalid("$name must be a string.") }
        return field.GetString()
    }

    private func Flag(args JsonElement, name string) bool -> switch Field(args, name).ValueKind {
        case JsonValueKind.True: true
        case JsonValueKind.False, JsonValueKind.Undefined: false
        default: throw Invalid("$name must be a boolean.")
    }

    private func Unsupported(label string, value string, values string) StructuredRequestException ->
        Invalid(InterfaceStrings.Format("SX-005",
            []StringSlot{StringSlot("label", label), StringSlot("value", value), StringSlot("values", values)}))

    private func Invalid(message string) StructuredRequestException ->
        StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams, message, nil))
}
