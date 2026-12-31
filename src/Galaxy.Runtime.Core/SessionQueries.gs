package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import System
import System.Buffers
import System.Collections.Generic
import System.Globalization
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

// This query source is live-only. Cold journal and record reads belong to the disk-backed catalog.
internal shared class SessionQueries {
    internal func IsLifecycle(method string) bool ->
        method is "session.setForeground" or "session.list" or "session.getMetadata" or
            "session.getLastId" or "session.getMessages"

    internal func RequiresCommittedSession(method string) bool ->
        method is "session.metadata.isProcessing" or "session.metadata.snapshot" or "session.metadata.activity" or
                  SessionOptionsRpc.UpdateMethod or SessionOptionsRpc.SetDirectoryMethod or SessionOptionsRpc.GetDirectoryMethod

    internal func Register(registry NativeHandlerRegistry) {
        for method in []string{"session.setForeground", "session.list", "session.getMetadata", "session.getLastId", "session.getMessages"} {
            registry.RegisterEngineHandled("server", method)
        }
        registry.RegisterSessionWithScope("session.metadata.isProcessing", (session, _, token) ->
            ProcessingAsync(session.Route!!, token))
        registry.RegisterSessionWithScope("session.metadata.snapshot", (session, _, token) ->
            SnapshotAsync(session.Route!!, token))
        registry.RegisterSessionWithScope("session.metadata.activity", (session, _, _) ->
            Task.FromResult(Activity(session.Route!!)))
    }

    internal func Invoke(connection ConnectionScope, method string, args JsonElement, token CancellationToken) JsonElement {
        token.ThrowIfCancellationRequested()
        if args.ValueKind is not (JsonValueKind.Object or JsonValueKind.Undefined) {
            throw SessionCreate.Invalid("Invalid params")
        }
        let engine = connection.Engine
        switch method {
            case "session.list" { return ListSessions(engine, args) }
            case "session.getLastId" { return LastId(engine) }
            case "session.setForeground" {
                if !connection.HasExperimentalOptIn {
                    throw StructuredRequestException(RequestAdmission.Experimental(method, nil))
                }
                engine.SetForeground(connection, RequireId(method, args), token)
                return empty
            }
            case "session.getMetadata" {
                let route = engine.FindOpenableSession(RequireId(method, args))?.Route
                return JsonSerializer.SerializeToElement(SessionGetMetadataResult{
                    Session: if route != nil { Entry(route) } else { nil }
                }, RpcJsonContext.Default.SessionGetMetadataResult)
            }
            default {
                let id = RequireId(method, args)
                let route = engine.FindOpenableSession(id)?.Route ?? throw Missing(id)
                return History(route, token)
            }
        }
    }

    private let empty JsonElement = JsonElement.Parse("{}")

    internal func Missing(id string) StructuredRequestException ->
        StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InternalError,
            InterfaceStrings.Format("S02-005", []StringSlot{StringSlot("id", id)}), nil))

    private func RequireId(method string, args JsonElement) string {
        if args.ValueKind != JsonValueKind.Object || !args.TryGetProperty("sessionId", out let value) ||
            value.ValueKind != JsonValueKind.String { throw SessionCreate.Invalid("Invalid params") }
        let (id, error) = SessionPreparation.ValidateBinding(method, args)
        if error != nil { throw StructuredRequestException(error) }
        return id!!
    }

    private func ListSessions(engine EngineScope, args JsonElement) JsonElement {
        let filter = if args.ValueKind == JsonValueKind.Object && args.TryGetProperty("filter", out let item) { item } else { empty }
        if filter.ValueKind != JsonValueKind.Object { throw SessionCreate.Invalid("Invalid params") }
        let cwd = ReadText(filter, "cwd")
        let gitRoot = ReadText(filter, "gitRoot")
        let repository = ReadText(filter, "repository")
        let branch = ReadText(filter, "branch")
        let entries = List[SessionMetadataWire]()
        for route in engine.Routes.SnapshotActive() {
            let entry = Entry(route)
            let context = entry.Context
            if (cwd == nil || cwd == context?.Cwd) &&
                (gitRoot == nil || gitRoot == context?.GitRoot) &&
                (repository == nil || repository == context?.Repository) &&
                (branch == nil || branch == context?.Branch) {
                entries.Add(entry)
            }
        }
        let ordered = entries.OrderByDescending(entry -> ParseTime(entry.ModifiedTime))
            .ThenBy(entry -> entry.SessionId, StringComparer.Ordinal)
        return JsonSerializer.SerializeToElement(SessionListResult{Sessions: List[SessionMetadataWire](ordered)},
            RpcJsonContext.Default.SessionListResult)
    }

    private func LastId(engine EngineScope) JsonElement {
        var selected string? = nil
        var newest DateTimeOffset? = nil
        for route in engine.Routes.SnapshotActive() {
            let journal = route.Events.ListingJournal()
            if journal.Detached || (!journal.HasContent && string.IsNullOrWhiteSpace(route.Identity.Name)) { continue }
            guard let modified = ParseTime(journal.DurableTimestamp) else { continue }
            let compared = if let previous = newest { modified.CompareTo(previous) } else { 1 }
            if compared > 0 || (compared == 0 && StringComparer.Ordinal.Compare(route.Key.Id, selected) < 0) {
                newest = modified
                selected = route.Key.Id
            }
        }
        return JsonSerializer.SerializeToElement(SessionGetLastIdResult{SessionId: selected},
            RpcJsonContext.Default.SessionGetLastIdResult)
    }

    private func ParseTime(text string?) DateTimeOffset? ->
        if DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.None, out let time) { time } else { nil }

    private func ReadText(obj JsonElement, key string) string? {
        if !obj.TryGetProperty(key, out let item) { return nil }
        if item.ValueKind != JsonValueKind.String { throw SessionCreate.Invalid("Invalid params") }
        return item.GetString()
    }

    private func Entry(route LiveSession) SessionMetadataWire {
        let metadata = route.Identity.Metadata
        let journal = route.Events.ListingJournal()
        let (context, _) = route.WorkingDirectory.ReadListing()
        return SessionMetadataWire{
            SessionId: route.Key.Id, StartTime: WireTime(route.StartedAt),
            ModifiedTime: journal.DurableTimestamp, Summary: metadata.Summary ?? journal.Summary,
            ClientName: route.Identity.CreatingClientName, LastClientName: route.Identity.LastClientName,
            Context: if context == nil { nil } else { SessionListingContext{
                Cwd: context.Cwd, GitRoot: context.GitRoot, Repository: context.Repository, Branch: context.Branch
            } }
        }
    }

    private async func ProcessingAsync(route LiveSession, token CancellationToken) Task[JsonElement] {
        let processing = await route.Events.CaptureListingAsync(_ -> route.QueueAndTurn.Drainer.ReadProcessing(), token).ConfigureAwait(false)
        return JsonSerializer.SerializeToElement(SessionMetadataIsProcessingResult{IsProcessing: processing},
            RpcJsonContext.Default.SessionMetadataIsProcessingResult)
    }

    private async func SnapshotAsync(route LiveSession, token CancellationToken) Task[JsonElement] {
        let pending = route.Events.CaptureListingAsync((journal ListingJournalState) -> {
            let metadata = route.Identity.Metadata
            let start = WireTime(route.StartedAt)
            let (context, workspace) = route.WorkingDirectory.ReadListing()
            return SessionMetadataSnapshotResult{
                SessionId: route.Key.Id, StartTime: start, ModifiedTime: journal.LiveTimestamp ?? start,
                Summary: metadata.Summary ?? journal.Summary, Name: route.Identity.Name,
                ClientName: route.Identity.CreatingClientName, LastClientName: route.Identity.LastClientName,
                Context: context, IsDetached: if journal.Detached { true } else { nil }, Workspace: workspace,
                IsProcessing: route.QueueAndTurn.Drainer.ReadProcessing()
            }
        }, token)
        let result = await pending.ConfigureAwait(false)
        return JsonSerializer.SerializeToElement(result, RpcJsonContext.Default.SessionMetadataSnapshotResult)
    }

    private func Activity(route LiveSession) JsonElement {
        let activity = route.QueueAndTurn.Activity.Read()
        return JsonSerializer.SerializeToElement(SessionMetadataActivityResult{
            State: SessionMetadataActivityResultState(activity.State),
            Since: WireTime(activity.Since), ToolName: activity.ToolName
        }, RpcJsonContext.Default.SessionMetadataActivityResult)
    }

    private func WireTime(time DateTimeOffset) string -> time.ToString("O", CultureInfo.InvariantCulture)

    private func History(route LiveSession, token CancellationToken) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: EventCoreLimits.RecordNesting + 2})
        writer.WriteStartObject()
        writer.WriteStartArray("events")
        for event in route.Events.ReadPublicHistory(token) {
            SessionEventDelivery.WriteEnvelope(writer, event)
        }
        writer.WriteEndArray()
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting + 2})
    }
}
