package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Prompts
import Galaxy.Runtime.Core.Providers
import System
import System.Buffers.Text
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Text.Encodings.Web
import System.Text.Json
import System.Text.RegularExpressions
import System.Threading
import System.Threading.Tasks

internal enum SendMode { Enqueue, Immediate, Interrupt }
internal enum SendAgentMode { Interactive, Plan, Autopilot, Shell }

internal data class SendTurnOptions(
    SessionId string, Mode SendMode, Prepend bool, AgentMode SendAgentMode?,
    RequestHeaders ImmutableDictionary[string, string]?, ResponseFormat JsonElement?, ReasoningEffort CatalogEffort?,
    Traceparent string?, Tracestate string?, ClientTurnId string?, Wait bool)

internal data class SendMessageOptions(Prompt string, DisplayPrompt string?, Attachments JsonElement?,
                                       RequiredTool string?, Source string?, AttachmentXmlVersion int32? = nil) {
    internal prop DisplayText string -> DisplayPrompt ?? Prompt

    internal func WriteAttachmentData(writer Utf8JsonWriter) {
        if let attachments = Attachments {
            writer.WritePropertyName("attachments")
            writer.WriteRawValue(attachments.GetRawText(), skipInputValidation: true)
        }
        if let version = AttachmentXmlVersion {
            writer.WriteNumber(ConversationAttachments.XmlVersionMember, version)
        }
    }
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
    private let admissionModes []string = []string{"enqueue", "immediate"}

    internal func ReadSingle(args JsonElement, owningHost bool = false) ValidatedSend ->
        ReadSingleCore(args, owningHost, nil)

    internal func ReadBoundSingle(args JsonElement, sessionId string, owningHost bool, experimental bool = false,
                                  structured bool = false) ValidatedSend {
        if !experimental { RejectExperimentalAttachments(args, "session.send", batch: false) }
        CheckAdmissionMode(args)
        return ReadSingleCore(WithoutClientMessageIds(args), owningHost, sessionId, structured)
    }

    private func CheckAdmissionMode(args JsonElement) {
        let mode = Field(args, "mode")
        if mode.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Null) &&
           (mode.ValueKind != JsonValueKind.String || Array.IndexOf(admissionModes, mode.GetString()!!) < 0) {
            throw StructuredRequestException(RequestErrorFinalization.InvalidEnumValue("send mode", mode, admissionModes))
        }
    }

    private func ReadSingleCore(args JsonElement, owningHost bool, boundSessionId string?, structured bool = false) ValidatedSend {
        let message = ReadMessage(args, out let stripped)
        CheckFields(args, messageFields, turnFields, if owningHost { "actor" } else { nil })
        let actor = Field(args, "actor")
        if actor.ValueKind != JsonValueKind.Undefined {
            CheckFields(actor, []string{"id", "name", "kind"})
            if Text(actor, "id") == nil || Text(actor, "name") == nil || Text(actor, "kind") is not ("idp" or "guest") {
                throw Invalid("Invalid actor.")
            }
        }
        let options = ReadTurn(args, boundSessionId, structured)
        let parameters = if stripped {
            Rewrite(args, skip: name -> name == "attachments", add: message.WriteAttachmentData)
        } else { args.Clone() }
        return ValidatedSend(message, options, parameters)
    }

    private func WithoutClientMessageIds(args JsonElement) JsonElement {
        if args.ValueKind != JsonValueKind.Object { return args }
        if Field(args, "messageId").ValueKind == JsonValueKind.Undefined &&
           Field(args, "__galaxyMessageId").ValueKind == JsonValueKind.Undefined &&
           Field(args, "__galaxyOriginatingMessageId").ValueKind == JsonValueKind.Undefined { return args }
        return Rewrite(args, skip: name -> name is "messageId" or "__galaxyMessageId" or "__galaxyOriginatingMessageId")
    }

    internal func Normalize(request ValidatedSend, mode SessionMode, visible bool) ValidatedSend {
        let agentMode = switch mode {
            case SessionMode.Plan: SendAgentMode.Plan
            case SessionMode.Autopilot: SendAgentMode.Autopilot
            default: request.Options.AgentMode ?? SendAgentMode.Interactive
        }
        let defaultUser = visible && request.Options.Mode == SendMode.Immediate && request.Message.Source == nil
        let wireMode = switch agentMode {
            case SendAgentMode.Plan: "plan"
            case SendAgentMode.Autopilot: "autopilot"
            case SendAgentMode.Shell: "shell"
            default: "interactive"
        }
        let omitNullMode = Field(request.ParamsJson, "mode").ValueKind == JsonValueKind.Null
        let parameters = Rewrite(request.ParamsJson, skip: name -> name == "agentMode" || (omitNullMode && name == "mode"),
            add: writer -> {
                writer.WriteString("agentMode", wireMode)
                if defaultUser { writer.WriteString("source", "user") }
            })
        return ValidatedSend(if defaultUser { request.Message with { Source = "user" } } else { request.Message },
            request.Options with { AgentMode = agentMode }, parameters)
    }

    private func Rewrite(args JsonElement, skip Func[string, bool], add Action[Utf8JsonWriter]? = nil) JsonElement {
        using let buffer = MemoryStream()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        for field in args.EnumerateObject() {
            if skip(field.Name) { continue }
            writer.WritePropertyName(field.Name)
            writer.WriteRawValue(field.Value.GetRawText(), skipInputValidation: true)
        }
        add?.Invoke(writer)
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.ToArray(), JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
    }

    internal func ReadBatch(args JsonElement, experimental bool = false, boundSessionId string? = nil) ValidatedSendBatch {
        if !experimental { RejectExperimentalAttachments(args, "session.sendMessages", batch: true) }
        if boundSessionId != nil { CheckAdmissionMode(args) }
        CheckFields(args, turnFields, extra: "messages")
        let messages = Field(args, "messages")
        if messages.ValueKind != JsonValueKind.Array { throw Invalid("sendMessages requires an array 'messages'.") }
        let options = ReadTurn(args, boundSessionId)
        let items = ImmutableArray.CreateBuilder[SendMessageOptions](messages.GetArrayLength())
        for item in messages.EnumerateArray() {
            let message = ReadMessage(item, out _)
            CheckFields(item, messageFields)
            items.Add(message)
        }
        return ValidatedSendBatch(items.MoveToImmutable(), options)
    }

    internal func ReadAdmittedMessage(args JsonElement) SendMessageOptions {
        let attachments = Field(args, "attachments")
        return SendMessageOptions(Text(args, "prompt") ?? throw Invalid("Missing admitted prompt."), Text(args, "displayPrompt"),
            if attachments.ValueKind == JsonValueKind.Array { attachments } else { nil },
            Text(args, "requiredTool"), Text(args, "source"), ProjectionField.Int(args, ConversationAttachments.XmlVersionMember))
    }

    internal func ExperimentalAttachmentField(args JsonElement, batch bool) string? {
        if !batch { return if HasExperimentalAttachment(args) { "attachments" } else { nil } }
        let messages = Field(args, "messages")
        if messages.ValueKind == JsonValueKind.Array {
            for message in messages.EnumerateArray() {
                if HasExperimentalAttachment(message) { return "messages.attachments" }
            }
        }
        return nil
    }

    private func HasExperimentalAttachment(args JsonElement) bool {
        let attachments = Field(args, "attachments")
        if attachments.ValueKind == JsonValueKind.Array {
            for attachment in attachments.EnumerateArray() {
                let kind = ContractValidation.ReadString(Field(attachment, "type"))
                if kind != nil && SendAttachment.IsKnownType(kind) &&
                   (kind.StartsWith("github_", StringComparison.Ordinal) || kind is "extension_context" or "session_reference") {
                    return true
                }
            }
        }
        return false
    }

    private func RejectExperimentalAttachments(args JsonElement, method string, batch bool) {
        if let field = ExperimentalAttachmentField(args, batch) {
            throw StructuredRequestException(RequestAdmission.Experimental(method, field))
        }
    }

    private func ReadMessage(args JsonElement, out stripped bool) SendMessageOptions {
        stripped = false
        let prompt = Field(args, "prompt")
        if prompt.ValueKind != JsonValueKind.String {
            throw Invalid(InterfaceStrings.Format(StringKeys.S05_007))
        }
        let source = Text(args, "source")
        if source != nil && !sourcePattern.IsMatch(source) { throw Invalid("Invalid send source.") }
        var attachments = Field(args, "attachments")
        if attachments.ValueKind != JsonValueKind.Undefined {
            if attachments.ValueKind != JsonValueKind.Array { throw Invalid("attachments must be an array.") }
            if ContractValidation.HasDuplicateMembers(attachments) {
                throw Invalid("attachments must not contain duplicate object members.")
            }
            for item in attachments.EnumerateArray() {
                let kind = Text(item, "type")
                if kind == nil || !SendAttachment.IsKnownType(kind) {
                    throw Invalid("attachments must have a supported type.")
                }
                if (kind is "file" or "directory") && item.TryGetProperty("taggedFilesEntry", out let entry) {
                    if entry.ValueKind != JsonValueKind.String { throw Invalid("Invalid attachment fields.") }
                    stripped = true
                }
            }
            if stripped { attachments = RewriteAttachments(attachments, nil, "taggedFilesEntry") }
            for item in attachments.EnumerateArray() {
                ValidateSendAttachmentFields(item, Text(item, "type")!!)
                try {
                    let attachment = ContractWire.Read(item, SessionEventsJsonContext.Default.SendAttachment)
                    if attachment.ValidateRequiredAssigned("attachment", HashSet[object](ReferenceEqualityComparer.Instance)) != nil {
                        throw Invalid("Invalid attachment fields.")
                    }
                    switch attachment {
                        case file is SendAttachmentFile {
                            let path = file.Data.Path
                            let lines = file.Data.LineRange
                            if !PromptXml.IsValidText(path) || !AbsoluteAttachmentPath(path) ||
                               (lines != nil && (lines.Start < 1 || lines.End < lines.Start)) {
                                throw Invalid("Invalid attachment fields.")
                            }
                        }
                        case directory is SendAttachmentDirectory {
                            let path = directory.Data.Path
                            if !PromptXml.IsValidText(path) || !AbsoluteAttachmentPath(path) {
                                throw Invalid("Invalid attachment fields.")
                            }
                        }
                        case reference is SendAttachmentGithubReference {
                            if !PromptXml.IsValidText(reference.Data.Title) ||
                               !PromptXml.IsValidText(reference.Data.ReferenceType) ||
                               !PromptXml.IsValidText(reference.Data.State) ||
                               !PromptXml.IsValidText(reference.Data.Url) {
                                throw Invalid("Invalid attachment fields.")
                            }
                        }
                        case selection is SendAttachmentSelection {
                            if let bounds = selection.Data.Selection {
                                let start = bounds.Start!!
                                let end = bounds.End!!
                                if start.Line < 0 || start.Character < 0 || end.Line < 0 || end.Character < 0 {
                                    throw Invalid("Invalid attachment fields.")
                                }
                            }
                        }
                        case blob is SendAttachmentBlob {
                            if let data = blob.Data.Data {
                                if !Base64.IsValid(data.AsSpan()) { throw Invalid("Invalid attachment fields.") }
                            }
                        }
                        case _ is SendAttachmentExtensionContext {
                            if !ContractValidation.IsDateTime(Field(item, "capturedAt")) {
                                throw Invalid("Invalid attachment fields.")
                            }
                        }
                    }
                } catch (JsonException) {
                    throw Invalid("Invalid attachment fields.")
                }
            }
        }
        return SendMessageOptions(prompt.GetString()!!, Text(args, "displayPrompt"),
            if stripped { attachments }
            else if attachments.ValueKind == JsonValueKind.Undefined { nil } else { attachments.Clone() },
            Text(args, "requiredTool"), source)
    }

    // The shared wire types can also describe recorded data, where these rules do not apply.
    private func ValidateSendAttachmentFields(item JsonElement, kind string) {
        for field in item.EnumerateObject() {
            let name = field.Name
            let runtimeOwned = switch kind {
                case "file": name is "assetId" or "mimeType" or "byteLength" or "omittedReason" or "data" or "assetData"
                case "blob": name is "byteLength" or "omittedReason"
                default: false
            }
            if runtimeOwned { throw Invalid("Invalid attachment fields.") }
            if field.Value.ValueKind != JsonValueKind.Null { continue }
            let optionalNonNullable = switch kind {
                case "file": name is "displayName" or "lineRange"
                case "directory": name == "displayName"
                case "selection": name is "selection" or "text"
                case "github_actions_job": name == "conclusion"
                case "github_repository": name is "ref" or "description"
                case "github_file_diff": name is "base" or "head"
                case "blob": name is "displayName" or "data" or "assetId"
                case "extension_context": name is "canvasId" or "instanceId"
                case "session_reference": name == "label"
                default: false
            }
            if optionalNonNullable { throw Invalid("Invalid attachment fields.") }
        }
    }

    private func AbsoluteAttachmentPath(path string) bool ->
        Path.IsPathFullyQualified(path) || path.StartsWith("/", StringComparison.Ordinal) ||
        (path.Length >= 3 && char.IsAsciiLetter(path[0]) && path[1] == ':' && (path[2] is '\\' or '/')) ||
        (path.StartsWith("\\\\", StringComparison.Ordinal) && path.IndexOf('\\', 2) > 2)

    internal func AdmitAttachments(request ValidatedSend, nameOf Func[string, string?]?) ValidatedSend {
        return WithAttachments(request, AdmitAttachments(request.Message, nameOf))
    }

    internal async func PrepareAttachmentsAsync(request ValidatedSend, nameOf Func[string, string?]?,
        filesForPath Func[string, IWorkspaceFiles]?, token CancellationToken) Task[ValidatedSend] {
        let message = await PrepareAttachmentsAsync(request.Message, nameOf, filesForPath, token).ConfigureAwait(false)
        return WithAttachments(request, message)
    }

    internal async func PrepareAttachmentsAsync(request SendMessageOptions, nameOf Func[string, string?]?,
        filesForPath Func[string, IWorkspaceFiles]?, token CancellationToken) Task[SendMessageOptions] {
        let message = AdmitAttachments(request, nameOf)
        if filesForPath == nil || message.Attachments == nil { return message }
        let attachments = message.Attachments.Value
        let lines = await AttachmentIntake.FreezeAsync(attachments, filesForPath, token).ConfigureAwait(false)
        if lines.Count == 0 { return message }
        return message with { Attachments = RewriteAttachments(attachments, lines, "taggedFilesEntry") }
    }

    private func WithAttachments(request ValidatedSend, message SendMessageOptions) ValidatedSend {
        if object.ReferenceEquals(message, request.Message) { return request }
        let parameters = Rewrite(request.ParamsJson, skip: name -> name == "attachments" ||
            name == ConversationAttachments.XmlVersionMember, add: message.WriteAttachmentData)
        return ValidatedSend(message, request.Options, parameters)
    }

    internal func AdmitAttachments(message SendMessageOptions, nameOf Func[string, string?]?) SendMessageOptions {
        if let attachments = message.Attachments {
            if attachments.GetArrayLength() == 0 { return message }
            let labels = Dictionary[int32, string]()
            for i in 0 ... attachments.GetArrayLength() {
                let item = attachments[i]
                if Text(item, "type") == "session_reference" && !item.TryGetProperty("label", out _) {
                    let id = Text(item, "sessionId")!!
                    let name = nameOf?.Invoke(id)
                    labels.Add(i, if string.IsNullOrEmpty(name) { id } else { name })
                }
            }
            if labels.Count != 0 || message.AttachmentXmlVersion != ConversationAttachments.CurrentXmlVersion {
                return message with {
                    Attachments = if labels.Count == 0 { attachments } else { RewriteAttachments(attachments, labels, "label") },
                    AttachmentXmlVersion = ConversationAttachments.CurrentXmlVersion
                }
            }
        }
        return message
    }

    private func RewriteAttachments(attachments JsonElement, values Dictionary[int32, string]?,
                                    property string) JsonElement {
        using let buffer = MemoryStream()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartArray()
        for i in 0 ... attachments.GetArrayLength() {
            let item = attachments[i]
            let kind = Text(item, "type")
            let value = if values != nil && values.TryGetValue(i, out let replacement) { replacement } else { nil }
            let strip = values == nil && (kind is "file" or "directory") && item.TryGetProperty(property, out _)
            if value != nil || strip {
                let frozen = value != nil && property == "taggedFilesEntry"
                writer.WriteStartObject()
                for field in item.EnumerateObject() {
                    if field.NameEquals(property) ||
                       (frozen && (field.Name == "assetId" ||
                           (kind == "file" && field.Name is "mimeType" or "byteLength" or "omittedReason"))) { continue }
                    writer.WritePropertyName(field.Name)
                    writer.WriteRawValue(field.Value.GetRawText(), skipInputValidation: true)
                }
                if value != nil { writer.WriteString(property, value) }
                writer.WriteEndObject()
            } else {
                writer.WriteRawValue(item.GetRawText(), skipInputValidation: true)
            }
        }
        writer.WriteEndArray()
        writer.Flush()
        return JsonElement.Parse(buffer.ToArray(), JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
    }

    private func ReadTurn(args JsonElement, boundSessionId string? = nil, structured bool = false) SendTurnOptions {
        let supplied = Text(args, "sessionId")
        if supplied != nil && boundSessionId != nil && supplied != boundSessionId {
            throw Invalid("Send target does not match the session.")
        }
        let sessionId = boundSessionId ?? supplied ?? throw Invalid("send requires a string 'sessionId'.")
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
            ResponseFormat(args, mode, structured), effort, Text(args, "traceparent"), Text(args, "tracestate"),
            Text(args, "clientTurnId"), Flag(args, "wait"))
    }

    private func ResponseFormat(args JsonElement, mode SendMode, structured bool) JsonElement? {
        let format = Field(args, "responseFormat")
        if format.ValueKind == JsonValueKind.Undefined {
            if structured { throw Invalid("A wrapped JSON schema requires responseFormat.") }
            return nil
        }
        if mode != SendMode.Enqueue { throw Invalid("responseFormat requires enqueue mode.") }
        CheckFields(format, []string{"type", "jsonSchema"})
        let schema = Field(format, "jsonSchema")
        if Text(format, "type") != "json_schema" ||
            schema.ValueKind is not (JsonValueKind.Object or JsonValueKind.True or JsonValueKind.False) {
            throw Invalid("responseFormat requires type 'json_schema' and a JSON schema.")
        }
        if structured {
            CheckFields(schema, []string{"name", "strict", "schema"})
            if Field(schema, "name").ValueKind != JsonValueKind.String ||
                Field(schema, "strict").ValueKind is not (JsonValueKind.True or JsonValueKind.False) ||
                Field(schema, "schema").ValueKind != JsonValueKind.Object {
                throw Invalid("A wrapped JSON schema requires a name, a strict flag, and an object schema.")
            }
        }
        if SchemaBytes(schema) > MaxSchemaBytes { throw Invalid("responseFormat JSON schema exceeds 32 MiB.") }
        return if structured {
            Rewrite(format, skip: name -> name == "jsonSchema", add: output -> {
                output.WritePropertyName("json_schema")
                output.WriteRawValue(schema.GetRawText(), skipInputValidation: true)
            })
        } else { format.Clone() }
    }

    // The compact serialized size. Escaped lone surrogates cannot be re-serialized, so such a schema is measured by
    // its source text; the schema itself is always forwarded as its original bytes.
    private func SchemaBytes(schema JsonElement) int64 {
        try {
            using let writer = Utf8JsonWriter(Stream.Null, JsonWriterOptions { Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping })
            schema.WriteTo(writer)
            writer.Flush()
            return writer.BytesCommitted
        } catch (InvalidOperationException) {
            return int64(System.Text.Encoding.UTF8.GetByteCount(schema.GetRawText()))
        }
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
