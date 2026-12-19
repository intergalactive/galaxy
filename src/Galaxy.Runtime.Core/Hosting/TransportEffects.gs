package Galaxy.Runtime.Core.Hosting

internal shared class TransportEffects {
    internal let Names []string = []string{
        "session_invoke_api_method", "session_send", "custom_agent_prompt", "custom_agent_system_prompt",
        "fetch_cli_documentation_help", "shell_authentication_cancel", "shell_authentication_request",
        "shell_cancel_user_requested", "shell_end_operation", "shell_execute_user_requested",
        "shell_try_start_operation"
    }
}
