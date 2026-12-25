package Galaxy.Runtime.Core

import System
import System.Buffers
import System.Collections.Generic
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class FeatureFlagRpc {
    internal const ReadMethod string = "session.featureFlags.read"
    private const ConfigureMethod string = "session.featureFlags.configure"
    private const UpdateMethod string = "session.featureFlags.update"

    internal func Register(registry NativeHandlerRegistry) {
        registry.RegisterServer("featureFlags.listMetadata", ListMetadata)
        registry.RegisterServerWithConnection("featureFlags.resolve", Resolve)
        registry.RegisterServerWithConnection("featureFlags.resolveStartupGates", ResolveStartupGates)
        registry.RegisterSessionWithScope(ConfigureMethod, Configure)
        registry.RegisterSessionWithScope(UpdateMethod, Update)
        registry.RegisterSessionWithScope(ReadMethod, ReadAsync)
    }

    private func ListMetadata(args JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        RequireObject(args)
        return Task.FromResult(Write(writer -> {
            writer.WriteStartArray("flags")
            for flag in FeatureFlagCatalog.Entries {
                writer.WriteStartObject()
                writer.WriteString("name", flag.Name)
                writer.WriteStartArray("aliases")
                for alias in flag.Aliases { writer.WriteStringValue(alias) }
                writer.WriteEndArray()
                writer.WriteString("availability", switch flag.Availability {
                    case FeatureFlagAvailability.On: "on"
                    case FeatureFlagAvailability.Off: "off"
                    default: "experimental"
                })
                if let description = flag.ExperimentalDescription { writer.WriteString("experimental_description", description) }
                writer.WriteEndObject()
            }
            writer.WriteEndArray()
        }))
    }

    private func Resolve(connection ConnectionScope, args JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        RequireObject(args)
        let experimental = switch Member(args, "isExperimentalMode").ValueKind {
            case JsonValueKind.True: true
            case JsonValueKind.False: false
            case JsonValueKind.Undefined: default(bool?)
            default: throw InvalidParams()
        }
        let engine = connection.Engine
        let flags = engine.ResolveFeatureFlags(experimental, ReadMap(args, "base"), engine.RuntimeSettings, nil,
            ReadMap(args, "overrides"))
        return Task.FromResult(Write(writer -> WriteFlags(writer, flags.Snapshot())))
    }

    private func ResolveStartupGates(connection ConnectionScope, args JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        RequireObject(args)
        let gates = connection.Engine.ProviderGates
        return Task.FromResult(Write(writer -> {
            writer.WriteStartObject("flags")
            writer.WriteBoolean("CLAUDE_AGENT_PROVIDER", gates.ClaudeAgent)
            writer.WriteBoolean("GITHUB_COPILOT_PROVIDER", gates.GitHubCopilot)
            writer.WriteEndObject()
        }))
    }

    private func Configure(session SessionScope, args JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let overrides = ReadMap(args, "overrides")
        try {
            return Task.FromResult(WriteState(session.FeatureFlags.Configure(overrides)))
        } catch (ObjectDisposedException) {
            throw SessionClosed(ConfigureMethod, session.PublicId)
        }
    }

    private func Update(session SessionScope, args JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let overrides = ReadMap(args, "overrides") ?? throw InvalidParams()
        try {
            return Task.FromResult(WriteState(session.FeatureFlags.ApplyOverrides(overrides)))
        } catch (ObjectDisposedException) {
            throw SessionClosed(UpdateMethod, session.PublicId)
        }
    }

    private async func ReadAsync(session SessionScope, args JsonElement, token CancellationToken) Task[JsonElement] {
        let member = Member(args, "revision")
        var revision int64? = nil
        if member.ValueKind != JsonValueKind.Undefined {
            if member.ValueKind != JsonValueKind.Number || !member.TryGetInt64(out let value) || value < 0 {
                throw InvalidParams()
            }
            revision = value
        }
        let pending = session.FeatureFlags.ReadAsync(revision, token)
        let state = await pending.ConfigureAwait(false)
        if state == nil { throw SessionClosed(ReadMethod, session.PublicId) }
        return WriteState(state)
    }

    private func SessionClosed(method string, id string) StructuredRequestException ->
        StructuredRequestException(SessionPreparation.UnknownSession(method, id))

    private func Member(args JsonElement, name string) JsonElement ->
        if args.ValueKind == JsonValueKind.Object && args.TryGetProperty(name, out let member) {
            member
        } else { default(JsonElement) }

    private func RequireObject(args JsonElement) {
        if !(args.ValueKind is JsonValueKind.Undefined or JsonValueKind.Object) { throw InvalidParams() }
    }

    private func ReadMap(args JsonElement, name string) IReadOnlyDictionary[string, bool]? {
        let raw = Member(args, name)
        if raw.ValueKind == JsonValueKind.Undefined { return nil }
        if raw.ValueKind != JsonValueKind.Object { throw InvalidParams() }
        let values = Dictionary[string, bool](StringComparer.Ordinal)
        for entry in raw.EnumerateObject() {
            if !(entry.Value.ValueKind is JsonValueKind.True or JsonValueKind.False) { throw InvalidParams() }
            values[entry.Name] = entry.Value.GetBoolean()
        }
        return values
    }

    private func InvalidParams() StructuredRequestException ->
        StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams, "Invalid params", nil))

    private func WriteState(state FeatureFlagSnapshot) JsonElement -> Write(writer -> {
        writer.WriteNumber("revision", state.Revision)
        WriteFlags(writer, state)
    })

    private func WriteFlags(writer Utf8JsonWriter, state FeatureFlagSnapshot) {
        writer.WriteStartObject("flags")
        for name in state.Values.Keys.Order(StringComparer.Ordinal) {
            writer.WriteBoolean(name, state.Values[name])
        }
        writer.WriteEndObject()
    }

    private func Write(body Action[Utf8JsonWriter]) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        body(writer)
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan)
    }
}
