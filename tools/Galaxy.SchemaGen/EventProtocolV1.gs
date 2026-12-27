package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.IO
import System.Text.Json

public shared class EventDiagnosticCatalog {
    public let ErrorTypes []string = LoadValues("errorType")
    public let WarningTypes []string = LoadValues("warningType")
    public let InfoTypes []string = LoadValues("infoType")
    public let Remediations []string = LoadValues("remediation")

    private func LoadValues(key string) []string {
        using let stream = typeof(EventDiagnosticCatalog).Assembly.GetManifestResourceStream("Data/diagnostic-event-enums.json")!!
        using let doc = JsonDocument.Parse(stream)
        let list = List[string]()
        for item in doc.RootElement.GetProperty(key).EnumerateArray() {
            list.Add(item.GetString()!!)
        }
        return list.ToArray()
    }
}

// Protocol v1 names are independent of the order in which payloads are authored.
internal shared class EventProtocolV1 {
    internal let Stable HashSet[string] = HashSet[string](StringComparer.Ordinal) {
        "session.start", "session.resume", "session.shutdown", "session.idle", "assistant.idle",
        "session.error", "session.warning", "session.info", "session.title_changed", "session.model_change", "abort",
        "user.message", "assistant.turn_start", "assistant.turn_end", "assistant.message_start",
        "assistant.message_delta", "assistant.reasoning_delta", "assistant.message", "assistant.reasoning", "assistant.usage",
        "tool.execution_start", "tool.execution_complete", "tool.shell_output", "external_tool.requested", "external_tool.completed",
        "permission.requested", "permission.completed", "user_input.requested", "user_input.completed",
        "exit_plan_mode.requested", "exit_plan_mode.completed", "elicitation.requested", "elicitation.completed",
        "session.compaction_start", "session.compaction_complete", "subagent.started", "subagent.completed", "subagent.failed"
    }

    internal let Narrowings Dictionary[string, []string] = Dictionary[string, []string](StringComparer.Ordinal) {
        ["assistant.message"] = []string{
            "reasoningOpaque", "encryptedContent", "reasoningBlocks", "reasoningWireField", "serverTools", "citations"
        },
        ["assistant.usage"] = []string{
            "premiumRequests", "quotaSnapshots", "transport", "requestBodyBytes", "requestBodyWireBytes", "apiEndpoint",
            "websocketFallbackReason", "websocketFallbackAfterMs", "websocketFallbackErrorKind", "websocketFallbackStatusCode",
            "websocketFallbackCloseCode", "websocketFallbackReconnectAttempted", "websocketFallbackStartedThisCall",
            "routedBy", "hookAdjusted", "escalated", "messageThread", "serviceTier", "queueWaitMs", "promptCacheBreak",
            "seedSent", "timings"
        },
        ["session.error"] = []string{"stack", "statusCode", "providerCallId", "url"},
        ["tool.execution_complete"] = []string{"verifier", "codeIndex"},
        ["user.message"] = []string{"codeContext"},
        ["exit_plan_mode.requested"] = []string{"freshContext"},
        ["exit_plan_mode.completed"] = []string{"freshContext"},
        ["session.compaction_start"] = []string{"fromEventId", "native", "nativeCompaction"},
        ["session.compaction_complete"] = []string{"fromEventId", "native", "nativeCompaction"},
        ["subagent.started"] = []string{"worktree", "skillName", "transient"},
        ["subagent.completed"] = []string{"worktree", "skillName", "transient"},
        ["subagent.failed"] = []string{"worktree", "skillName", "transient"}
    }

    internal let PermissionFields Dictionary[string, []string] = Dictionary[string, []string](StringComparer.Ordinal) {
        ["shell"] = []string{"stdinFor", "protectedPaths", "credentialPaths", "githubWrite"},
        ["write"] = []string{"protectedPath"},
        ["read"] = []string{"credentialPath"}
    }

    internal func ExperimentalAttachment(tag string) bool ->
        tag.StartsWith("github_", StringComparison.Ordinal) || tag == "extension_context" || tag == "session_reference"

    internal let Internal HashSet[string] = HashSet[string](StringComparer.Ordinal) {
        "session.memory_changed", "session.usage_record", "assistant.turn_retry", "agent.interrupted", "prompt_cache_break",
        "model.call_final_result", "model.call_start", "program.execution", "skill.invoked_ref", "skill.context_delivered",
        "skill.context_delivered_ref", "sandbox.decision", "instruction.update_delivery", "session.context_message",
        "session.request_shape", "session.decision_record", "session.binary_asset", "session.queue_item",
        "session.queue_state", "session.run_started", "session.run_ended", "session.remote_send", "session.binary_removed"
    }

    // Schema pins, not emission-site overrides such as assistant.reasoning.
    internal let AlwaysEphemeral HashSet[string] = HashSet[string](StringComparer.Ordinal) {
        "session.idle", "assistant.idle", "session.title_changed", "session.todos_changed", "session.memory_changed",
        "session.snapshot_rewind", "session.history_switched", "session.completion_check_started", "session.autopilot_stopped",
        "session.custom_notification", "ui.ephemeral_query", "session.indexed_search", "pending_messages.modified",
        "assistant.turn_retry", "session.binary_removed", "assistant.intent", "assistant.message_start", "assistant.message_delta", "assistant.reasoning_delta",
        "assistant.tool_call_delta", "assistant.streaming_delta", "assistant.server_tool_progress", "agent.interrupted",
        "tool.shell_output", "tool.execution_progress", "external_tool.completed", "mcp_app.tool_call_complete",
        "assistant.usage", "session.usage_info", "session.budget_warning", "session.resume_drift", "model.call_start",
        "model.call_failure", "model.call_finished", "model.call_final_result", "prompt_cache_break", "session.compaction_summarized",
        "user_input.requested", "user_input.completed", "elicitation.requested", "elicitation.completed",
        "exit_plan_mode.requested", "exit_plan_mode.completed", "sandbox.decision", "session.managed_settings_resolved",
        "session.managed_settings_enforced", "session.managed_plugin_progress", "sampling.requested", "sampling.completed",
        "session.background_tasks_changed", "workflow.run_updated", "workflow.run_started", "workflow.run_settled",
        "hook.progress", "mcp.oauth_required", "mcp.oauth_completed", "mcp.headers_refresh_required", "mcp.headers_refresh_completed",
        "mcp.tools.list_changed", "mcp.resources.list_changed", "mcp.prompts.list_changed", "session.mcp_servers_loaded",
        "session.mcp_server_status_changed", "session.mcp_server_tools_loaded", "session.mcp_server_removed",
        "session.mcp_server_needs_reconnect", "session.tools_updated", "session.skills_loaded", "session.custom_agents_updated",
        "session.extensions_loaded", "session.extensions.attachments_pushed", "commands.changed", "command.queued",
        "command.execute", "command.completed", "capabilities.changed", "session.canvas.opened", "session.canvas.registry_changed",
        "session.canvas.closed", "session.canvas.unavailable", "ide.selection_changed", "ide.connection_changed",
        "ide.add_file_reference", "ide.elicitation_complete", "github.checks_progress"
    }
}
