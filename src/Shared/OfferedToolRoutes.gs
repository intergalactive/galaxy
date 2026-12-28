package Galaxy.Shared

import Galaxy.Base.Strings
import System.Collections.Generic

internal enum DispatchRoute {
    External, File, Search, Shell, Native
}

internal shared class OfferedToolRoutes {
    internal func IsOffered(inventoryKnown bool, listed bool) bool -> !inventoryKnown || listed

    internal func Unavailable(name string, available IEnumerable[string]) string ->
        InterfaceStrings.Format(StringKeys.S08_001, []StringSlot{
            StringSlot("name value", name), StringSlot("joined names", string.Join(", ", available))
        })

    internal func Resolve(name string, external bool, overridesBuiltin bool, mcp bool) DispatchRoute? {
        if external && (overridesBuiltin || name is not ("extensions_reload" or "extensions_manage")) {
            return DispatchRoute.External
        }
        if mcp { return nil }
        return switch name {
            case "view" or "create" or "edit" or "apply_patch" or "edit_notebook": DispatchRoute.File
            case "grep" or "rg" or "glob": DispatchRoute.Search
            case "bash" or "read_bash" or "write_bash" or "stop_bash" or "list_bash" or
                 "powershell" or "read_powershell" or "write_powershell" or "stop_powershell" or "list_powershell":
                DispatchRoute.Shell
            case "exit_plan_mode" or "list_canvas_capabilities" or "open_canvas" or "invoke_canvas_action" or
                 "run_dynamic_workflow" or "tool_search_tool" or "read_inbox" or "manage_schedule" or "read_agent" or
                 "list_agents" or "write_agent" or "stop_agent" or "skill" or "read_resource" or
                 "task" or "search_code_subagent" or "execution_subagent": DispatchRoute.Native
            default: nil
        }
    }
}
