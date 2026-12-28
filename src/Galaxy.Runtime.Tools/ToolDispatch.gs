package Galaxy.Runtime.Tools

import Galaxy.Shared
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public enum ToolDispatchRoute {
    External, File, Search, Shell, Native
}

public data class ToolDispatchInventory(Snapshot IReadOnlyList[ToolMetadataEntry]?,
                                        Live IReadOnlyList[ToolMetadataEntry]?,
                                        Projection IReadOnlyList[string]?)

public data class ToolDispatchRequest(Call ToolCall, Route ToolDispatchRoute,
                                      Arguments JsonElement?, Freeform string?)

public interface IToolDispatchBackend {
    func PreparePermission(request ToolDispatchRequest) ToolPermissionRequest;
    func DispatchAsync(request ToolDispatchRequest, token CancellationToken) Task[ToolBackendResult];
}

internal shared class ToolDispatch {
    internal func Prepare(call ToolCall, inventory ToolDispatchInventory) (ToolDispatchRequest?, ToolResult?) {
        let name = call.Input.Name
        if string.IsNullOrWhiteSpace(name) {
            let failure = SessionToolPlanning.MissingName()
            return (nil, failure with { TextResultForLlm = "Invalid input: " + failure.TextResultForLlm })
        }
        let entries = Dictionary[string, ToolMetadataEntry](StringComparer.Ordinal)
        let names = List[string]()
        let seen = HashSet[string](StringComparer.Ordinal)
        Add(inventory.Snapshot, entries, names, seen)
        Add(inventory.Live, entries, names, seen)
        if let projection = inventory.Projection {
            for projected in projection {
                if seen.Add(projected) { names.Add(projected) }
            }
        }

        let known = inventory.Snapshot != nil || inventory.Live != nil || inventory.Projection != nil
        if OfferedToolRoutes.IsOffered(known, seen.Contains(name)) {
            let metadata = if entries.TryGetValue(name, out let entry) { entry } else { nil }
            if let route = Route(name, metadata) {
                return ToolInvocationInput.Prepare(call, name, route, metadata)
            }
        }
        let available = List[string]()
        for offered in names {
            let metadata = if entries.TryGetValue(offered, out let entry) { entry } else { nil }
            if Route(offered, metadata).HasValue {
                available.Add(offered)
            }
        }
        return (nil, ToolResult(OfferedToolRoutes.Unavailable(name, available), ToolResultType.Failure))
    }

    private func Add(source IReadOnlyList[ToolMetadataEntry]?, entries Dictionary[string, ToolMetadataEntry],
                     names List[string], seen HashSet[string]) {
        if source == nil { return }
        let inSource = HashSet[string](StringComparer.Ordinal)
        for entry in source {
            if !inSource.Add(entry.Name) { continue }
            entries[entry.Name] = entry
            if seen.Add(entry.Name) { names.Add(entry.Name) }
        }
    }

    private func Route(name string, entry ToolMetadataEntry?) ToolDispatchRoute? {
        let external = entry?.Source == ToolSource.External
        let overridesBuiltin = entry != nil && external &&
            entry.Value.TryGetProperty("overridesBuiltInTool", out let overrides) && overrides.ValueKind == JsonValueKind.True
        guard let route = OfferedToolRoutes.Resolve(name, external, overridesBuiltin, entry?.Source == ToolSource.Mcp)
            else { return nil }
        return switch route {
            case DispatchRoute.External: ToolDispatchRoute.External
            case DispatchRoute.File: ToolDispatchRoute.File
            case DispatchRoute.Search: ToolDispatchRoute.Search
            case DispatchRoute.Shell: ToolDispatchRoute.Shell
            case DispatchRoute.Native: ToolDispatchRoute.Native
            default: nil
        }
    }
}
