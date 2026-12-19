package Galaxy.Runtime.Core.Hosting

internal shared class ExtensionsEffects {
    internal let Names []string = []string{
        "canvas_provider_call", "client_task_cancel", "external_tool_invoke", "external_tool_names",
        "external_tool_steering_acknowledge", "external_tool_steering_interrupt", "workflow_abort",
        "workflow_execute", "workflow_resolve_provider", "invalidate_plugin_caches", "plugin_stop_mcp_server"
    }
}
