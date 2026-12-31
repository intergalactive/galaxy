package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Tools
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import System
import System.Buffers
import System.Collections.Immutable
import System.Runtime.InteropServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class ExternalToolRpc {
    internal const SetMethod string = "session.tools.set"

    internal func Register(registry NativeHandlerRegistry) {
        registry.RegisterSessionWithConnection(SetMethod, SetAsync)
        registry.RegisterSessionWithScope("session.tools.getCurrentMetadata", GetMetadata)
        registry.RegisterServerWithConnection("tools.list", ListBuiltins)
        registry.RegisterSessionWithScope(ExternalToolPendingRequest.Kind.AnswerMethod, HandlePendingToolCall)
        registry.RegisterSessionWithScope("session.tools.listPendingRequests", ListPendingRequests)
        registry.RegisterSessionWithScope("session.tools.getBuiltinDescriptors", GetBuiltinDescriptors)
    }

    private let answered JsonElement = JsonElement.Parse("{\"success\":true}")
    private let unanswered JsonElement = JsonElement.Parse("{\"success\":false}")

    // The first accepted answer settles the call; later answers report that nobody awaits them.
    private func HandlePendingToolCall(session SessionScope, args JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let requestId = if args.TryGetProperty("requestId", out let value) && value.ValueKind == JsonValueKind.String {
            SessionId.ReadString(value)
        } else { throw SessionCreate.Invalid("requestId must be a string.") }
        if !Guid.TryParse(requestId, out let id) { return Task.FromResult(unanswered) }
        let outcome = session.PendingRequests.TryAnswer(ExternalToolPendingRequest.Kind.AnswerMethod, id, args)
        if outcome == PendingRequestAnswer.Invalid {
            throw SessionCreate.Invalid("Answer with either a result or a non-empty error string.")
        }
        return Task.FromResult(if outcome == PendingRequestAnswer.Accepted { answered } else { unanswered })
    }

    private func ListPendingRequests(session SessionScope, _ JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let buffer = ArrayBufferWriter[uint8]()
        {
            using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4})
            writer.WriteStartObject()
            writer.WriteStartArray("items")
            for pending in session.PendingRequests.ListPending(ExternalToolPendingRequest.Kind.Name) {
                writer.WriteStartObject()
                writer.WriteString("requestId", pending.RequestId)
                writer.WriteString("toolCallId", pending.ToolCallId ?? "")
                for field in []string{"toolName", "arguments", "providerId", "agentId"} {
                    if pending.Payload.TryGetProperty(field, out let member) { WriteRaw(writer, field, member) }
                }
                writer.WriteEndObject()
            }
            writer.WriteEndArray()
            writer.WriteEndObject()
        }
        return Task.FromResult(JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4}))
    }

    private func GetBuiltinDescriptors(_ SessionScope, _ JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let catalog = BuiltinToolPlan.Catalog()
        let definitions = BuiltinToolPlan.Serialize(catalog)
        let buffer = ArrayBufferWriter[uint8]()
        {
            using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4})
            writer.WriteStartObject()
            writer.WriteStartArray("tools")
            var index = 0
            for definition in definitions.EnumerateArray() {
                let tool = catalog[index]
                index++
                let payload = definition.GetProperty(if tool.IsCustom { "custom" } else { "function" })
                writer.WriteStartObject()
                writer.WriteString("name", tool.Name)
                writer.WriteString("description", tool.Description)
                if payload.TryGetProperty("parameters", out let schema) { WriteRaw(writer, "input_schema", schema) }
                if let instructions = tool.Instructions { writer.WriteString("instructions", instructions) }
                if tool.IsCustom { writer.WriteString("type", "custom") }
                if payload.TryGetProperty("format", out let format) { WriteRaw(writer, "format", format) }
                writer.WriteBoolean("isTerminal", tool.IsTerminal)
                writer.WriteBoolean("hasSummariseIntention", BuiltinToolPlan.HasIntention(tool.Name))
                writer.WriteEndObject()
            }
            writer.WriteEndArray()
            writer.WriteEndObject()
        }
        return Task.FromResult(JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4}))
    }

    private async func SetAsync(connection ConnectionScope, session SessionScope, args JsonElement,
                                token CancellationToken) Task[JsonElement] {
        let definitions = ExternalToolDefinitions.Read(args, required: true)
        let route = session.Route!!
        let dispatch = if connection.IsDirect { nil } else { RuntimeContext.Dispatch.Current }
        let delivery = if dispatch?.ToolSetSlot != nil {
            ExternalToolReplyGate(connection.ConnectionId, session.EventDelivery)
        } else { nil }
        var model string?
        var changed bool
        lock connection.Engine.SessionGate {
            token.ThrowIfCancellationRequested()
            if !connection.CanSetExternalToolsLocked(session) {
                throw SessionCreate.Invalid("Attach to the session before registering external tools.")
            }
            let selected = session.ModelSelection.Identity
            let bound = route.Tools.EffectiveModel ?? (if selected == nil { nil } else { session.Providers.BindModel(selected) })
            model = bound?.SelectionId
            if !definitions.Tools.IsEmpty {
                let offered = route.Tools.OfferedBuiltinsLocked(route, bound)
                ExternalToolDefinitions.ValidateClashes(definitions.Tools, offered.Tools)
            }
            changed = route.Tools.ReplaceExternalLocked(route, connection, definitions.Tools, delivery)
            if delivery != nil { dispatch!!.ExternalToolReply = delivery }
            connection.TrackDirectExternalToolsLocked(session, !definitions.Tools.IsEmpty)
            if changed {
                let update = ExternalToolUpdate(route.Tools.ExternalRevision, model)
                route.Tools.LastExternalUpdate = update
                route.Events.MarkExternalToolUpdate(update)
            }
        }
        try {
            if changed {
                let builder = SessionToolsUpdatedEventBuilder(model ?? "")
                let updated = route.Events.TryEmitAsync(route.Key.Id,
                    EventEmission(builder.EventType, builder.BuildRawData(), true), CancellationToken.None)
                let _ = await updated.ConfigureAwait(false)
            }
            for warning in definitions.Warnings {
                await SessionToolState.ReportWarningAsync(route, warning).ConfigureAwait(false)
            }
        } catch (failure Exception) {
            // A notice failure must not report rejection after the registration has committed.
            connection.Engine.Process.Logging.Write(RuntimeLogLevel.Warn, "Galaxy.Runtime.Core.ExternalToolRpc",
                "Could not publish tool registration notices: ${failure.GetType().Name}", engine: connection.Engine)
        }
        return JsonElement.Parse("{}")
    }

    private func GetMetadata(session SessionScope, _ JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let route = session.Route!!
        let current = route.Tools.ReadConfiguration(route)
        let model = route.Tools.EffectiveModel ?? session.ModelSelection.Identity
        let surface = current.BuildSurface(route, model, discoverMcp: true).Surface
        return Task.FromResult(WriteMetadata(surface?.Tools ?? ImmutableArray[SessionTool].Empty))
    }

    private func ListBuiltins(connection ConnectionScope, args JsonElement, token CancellationToken) Task[JsonElement] {
        if args.ValueKind is not (JsonValueKind.Object or JsonValueKind.Undefined) {
            throw SessionCreate.Invalid("Tool list parameters must be an object.")
        }
        var model string? = nil
        if args.ValueKind == JsonValueKind.Object && args.TryGetProperty("model", out let value) {
            if value.ValueKind != JsonValueKind.String { throw SessionCreate.Invalid("model must be a string.") }
            model = SessionId.ReadString(value)
        }
        token.ThrowIfCancellationRequested()
        using let providers = connection.Engine.OpenServerProviderRegistry()
        let identity = connection.Engine.SelectServerToolModel(providers, model)
        let facts = SessionToolComposition.ResolveServerFacts(providers, identity, connection.Engine.Fetch.Admission.Offline)
        let tools = BuiltinToolPlan.Assemble(facts).Tools
        return Task.FromResult(WriteMetadata(SessionToolComposition.Builtins(tools, BuiltinToolPlan.Serialize(tools))))
    }

    private func WriteMetadata(tools ImmutableArray[SessionTool]) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4})
        writer.WriteStartObject()
        writer.WriteStartArray("tools")
        for tool in tools {
            writer.WriteStartObject()
            writer.WriteString("name", tool.Name)
            writer.WriteString("source", switch tool.Source {
                case SessionToolSource.Builtin: "builtin"
                case SessionToolSource.Mcp: "mcp"
                case SessionToolSource.Custom: "external"
            })
            let isCustom = tool.Definition.TryGetProperty("custom", out let custom)
            let payload = if tool.Definition.TryGetProperty("function", out let function) { function }
                else if isCustom { custom } else { tool.Definition }
            if let external = tool.ExternalMetadata {
                for field in external.EnumerateObject() {
                    if let name = MetadataField(field) { WriteRaw(writer, name, field.Value) }
                }
            } else {
                if isCustom { writer.WriteString("type", "custom") }
                for field in []string{"description", "title", "isTerminal", "type", "format"} {
                    if payload.TryGetProperty(field, out let value) { WriteField(writer, field, value) }
                }
            }
            if payload.TryGetProperty("parameters", out let schema) { WriteRaw(writer, "input_schema", schema) }
            if let instructions = tool.Instructions { writer.WriteString("instructions", instructions) }
            if let server = tool.Server { writer.WriteString("mcpServerName", server) }
            if let name = tool.ServerTool { writer.WriteString("mcpToolName", name) }
            if let display = tool.ServerDisplayName { writer.WriteString("mcpServerDisplayName", display) }
            writer.WriteEndObject()
        }
        writer.WriteEndArray()
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4})
    }

    // Copies the parsed token's original UTF-8 bytes; the source was already validated when it was parsed.
    // ExternalToolDefinitions.Read writes these names verbatim; matching them avoids decoding client names.
    private func MetadataField(field JsonProperty) string? {
        for name in []string{"description", "title", "isTerminal", "idempotent", "defer", "skipPermission",
                             "overridesBuiltInTool", "hasHandler", "metadata", "namespace"} {
            if field.NameEquals(name) { return name }
        }
        return nil
    }

    private func WriteRaw(writer Utf8JsonWriter, name string, value JsonElement) {
        writer.WritePropertyName(name)
        writer.WriteRawValue(JsonMarshal.GetRawUtf8Value(value), skipInputValidation: true)
    }

    private func WriteField(writer Utf8JsonWriter, name string, value JsonElement) {
        writer.WritePropertyName(name)
        writer.WriteRawValue(value.GetRawText(), skipInputValidation: true)
    }
}
