package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import Galaxy.Base.Tools
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class ExternalToolRpc {
    internal const SetMethod string = "session.tools.set"

    internal func Register(registry NativeHandlerRegistry) {
        registry.RegisterSessionWithConnection(SetMethod, SetAsync)
        registry.RegisterSessionWithScope("session.tools.getCurrentMetadata", GetMetadata)
        registry.RegisterServerWithConnection("tools.list", ListBuiltins)
    }

    private async func SetAsync(connection ConnectionScope, session SessionScope, args JsonElement,
                                token CancellationToken) Task[JsonElement] {
        let definitions = ExternalToolDefinitions.Read(args, required: true)
        let route = session.Route!!
        var model string?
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
            route.Tools.ReplaceExternalLocked(connection, definitions.Tools)
        }
        let fields = Dictionary[string, JsonElement]()
        fields.Add("model", if model == nil { JsonElement.Parse("null") } else { EventEmissionFields.StringValue(model) })
        let data = EventEmissionFields.Payload(fields)
        let updated = route.Events.TryEmitAsync(route.Key.Id, EventEmission("session.tools_updated", data, true), CancellationToken.None)
        let _ = await updated.ConfigureAwait(false)
        for warning in definitions.Warnings {
            await SessionToolState.ReportWarningAsync(route, warning).ConfigureAwait(false)
        }
        return JsonElement.Parse("{}")
    }

    private func GetMetadata(session SessionScope, _ JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let route = session.Route!!
        if let inputs = route.Tools.Inputs {
            let selected = session.ModelSelection.Identity
            let model = route.Tools.EffectiveModel ?? (if selected == nil { nil } else { session.Providers.BindModel(selected) })
            let (surface, _) = inputs.Build(inputs.ResolveFacts(route, model), route.Tools.Policy, route.AgentTree.Depth == 0,
                diagnostics: false)
            return Task.FromResult(WriteMetadata(surface.Tools))
        }
        return Task.FromResult(WriteMetadata(ImmutableArray[SessionTool].Empty))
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
        let identity = providers.BindRunModel(nil, model)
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
                    if !field.NameEquals("name") && !field.NameEquals("parameters") { field.WriteTo(writer) }
                }
            } else {
                if isCustom { writer.WriteString("type", "custom") }
                for field in []string{"description", "title", "isTerminal", "type", "format"} {
                    if payload.TryGetProperty(field, out let value) { WriteField(writer, field, value) }
                }
            }
            if payload.TryGetProperty("parameters", out let schema) { WriteField(writer, "input_schema", schema) }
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

    private func WriteField(writer Utf8JsonWriter, name string, value JsonElement) {
        writer.WritePropertyName(name)
        writer.WriteRawValue(value.GetRawText(), skipInputValidation: true)
    }
}
