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

public interface IToolReadObserver {
    func RecordRead(path string);
}

public data class ToolDispatchRequest(Call ToolCall, Route ToolDispatchRoute,
                                      Arguments JsonElement?, Freeform string?, ReadObserver IToolReadObserver? = nil)

public interface IToolDispatchBackend {
    func PreparePermission(request ToolDispatchRequest) ToolPermissionRequest;
    func DispatchAsync(request ToolDispatchRequest, token CancellationToken) Task[ToolBackendResult];
}

// The only implementation is in the test assembly; product dispatch has no fixture names.
internal interface IToolFixtureRoute {
    func AcceptsFixture(name string) bool;
}

internal class ToolDispatch {
    private let entries Dictionary[string, ToolMetadataEntry] = Dictionary[string, ToolMetadataEntry](StringComparer.Ordinal)
    private let names List[string] = List[string]()
    private let seen HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let known bool

    internal init(inventory ToolDispatchInventory) {
        known = inventory.Snapshot != nil || inventory.Live != nil || inventory.Projection != nil
        Add(inventory.Snapshot)
        Add(inventory.Live)
        if let projection = inventory.Projection {
            for projected in projection {
                if seen.Add(projected) { names.Add(projected) }
            }
        }
    }

    internal func Metadata(name string) ToolMetadataEntry? ->
        if entries.TryGetValue(name, out let entry) { entry } else { nil }

    internal func OwnsAbortCleanup(name string?) bool {
        if name == nil { return false }
        let route = Route(name, Metadata(name))
        return route == ToolDispatchRoute.External ||
            (route == ToolDispatchRoute.Shell && name is ("bash" or "powershell"))
    }

    internal func SearchAlias(name string) string? {
        if !known || seen.Contains(name) || name is not ("rg" or "grep") { return nil }
        let alternative = if name == "rg" { "grep" } else { "rg" }
        if seen.Contains(alternative) {
            if let route = Route(alternative, Metadata(alternative)) {
                if route == ToolDispatchRoute.Search { return alternative }
            }
        }
        return nil
    }

    internal func Prepare(call ToolCall, fixture IToolFixtureRoute? = nil, repaired JsonElement? = nil)
        (ToolDispatchRequest?, ToolResult?) {
        let name = call.Input.Name
        if string.IsNullOrWhiteSpace(name) {
            let failure = SessionToolPlanning.MissingName()
            return (nil, failure with { TextResultForLlm = "Invalid input: " + failure.TextResultForLlm })
        }
        if OfferedToolRoutes.IsOffered(known, seen.Contains(name)) {
            let metadata = Metadata(name)
            if let route = Route(name, metadata) {
                return ToolInvocationInput.Prepare(call, name, route, metadata, repaired)
            }
            if FixtureAccepted(name, metadata, fixture) {
                return ToolInvocationInput.Prepare(call, name, ToolDispatchRoute.Native, metadata, repaired, fixture: true)
            }
        }
        let available = List[string]()
        for offered in names {
            let metadata = if entries.TryGetValue(offered, out let entry) { entry } else { nil }
            if Route(offered, metadata).HasValue || FixtureAccepted(offered, metadata, fixture) {
                available.Add(offered)
            }
        }
        return (nil, ToolResult(OfferedToolRoutes.Unavailable(name, available), ToolResultType.Failure))
    }

    private func FixtureAccepted(name string, metadata ToolMetadataEntry?, fixture IToolFixtureRoute?) bool ->
        metadata?.Source == ToolSource.Builtin && fixture?.AcceptsFixture(name) == true

    private func Add(source IReadOnlyList[ToolMetadataEntry]?) {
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
