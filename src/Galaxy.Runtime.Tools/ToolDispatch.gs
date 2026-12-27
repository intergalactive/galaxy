package Galaxy.Runtime.Tools

import Galaxy.Base.Strings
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
    func DispatchAsync(request ToolDispatchRequest, token CancellationToken) Task[ToolExecutionEnvelope];
}

internal shared class ToolDispatch {
    internal func Prepare(call ToolCall, inventory ToolDispatchInventory) (ToolDispatchRequest?, ToolResult?) {
        let name = call.Input.Name
        if string.IsNullOrWhiteSpace(name) { return (nil, SessionToolPlanning.MissingName()) }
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
        if !known || seen.Contains(name) {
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
        let text = InterfaceStrings.Format(StringKeys.S08_001, []StringSlot{
            StringSlot("name value", name), StringSlot("joined names", string.Join(", ", available))
        })
        return (nil, ToolResult(text, ToolResultType.Failure))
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
        if entry != nil {
            if entry.Source == ToolSource.External {
                if entry.Value.TryGetProperty("overridesBuiltInTool", out let overrides) &&
                    overrides.ValueKind == JsonValueKind.True { return ToolDispatchRoute.External }
                if name is not ("extensions_reload" or "extensions_manage") { return ToolDispatchRoute.External }
            }
            if entry.Source == ToolSource.Mcp { return nil }
        }
        return switch name {
            case "view" or "create" or "edit" or "apply_patch" or "edit_notebook": ToolDispatchRoute.File
            case "grep" or "rg" or "glob": ToolDispatchRoute.Search
            case "bash" or "read_bash" or "write_bash" or "stop_bash" or "list_bash" or
                 "powershell" or "read_powershell" or "write_powershell" or "stop_powershell" or "list_powershell":
                ToolDispatchRoute.Shell
            case "exit_plan_mode" or "list_canvas_capabilities" or "open_canvas" or "invoke_canvas_action" or
                 "extensions_reload" or "extensions_manage" or "run_dynamic_workflow" or
                 "tool_search_tool" or "read_inbox" or "send_inbox" or "manage_schedule" or "read_agent" or
                 "list_agents" or "write_agent" or "stop_agent" or "list_sessions" or "create_session" or
                 "send_session_message" or "close_session" or "rename_session" or "skill" or "read_resource" or
                 "task" or "search_code_subagent" or "execution_subagent": ToolDispatchRoute.Native
            default: nil
        }
    }
}
