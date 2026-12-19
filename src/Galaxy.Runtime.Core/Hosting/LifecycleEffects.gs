package Galaxy.Runtime.Core.Hosting

internal shared class LifecycleEffects {
    internal let Names []string = []string{
        "emit_event", "exit_plan_mode", "has_active_background_work", "managed_plugin_admission",
        "managed_plugin_retry", "permission_request_handler", "prepare_native_shutdown",
        "redeem_permission_recommendation", "schedule_resolve_command", "session_management_create",
        "session_management_close", "start_subagent"
    }
}
