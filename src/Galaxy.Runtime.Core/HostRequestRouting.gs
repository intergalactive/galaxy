package Galaxy.Runtime.Core

import System

internal enum HostRequestKind {
    ExternalTool, Permission, UserInputEvent, UserInputCallback, ExitPlanModeEvent, ExitPlanModeCallback,
    Elicitation, Sampling, McpOAuth, McpHeaderRefresh, ClientCommand
}

internal enum HostRequestDelivery { BroadcastEvent, DirectCallback }

internal enum HostRequestAudience { Owner, ToolOwnerOrSubscribers, EligibleSubscribers, Subscribers, OptedIn }

internal data class HostRequestRoute(Delivery HostRequestDelivery, Message string, Settlement string?,
                                    Audience HostRequestAudience, FirstAnswerWins bool,
                                    AlternateSettlement string? = nil)

internal shared class HostRequestRouting {
    internal func Get(kind HostRequestKind) HostRequestRoute -> switch kind {
        case HostRequestKind.ExternalTool: Event("external_tool.requested", "session.tools.handlePendingToolCall",
            HostRequestAudience.ToolOwnerOrSubscribers)
        case HostRequestKind.Permission: Event("permission.requested", "session.permissions.handlePendingPermissionRequest",
            HostRequestAudience.EligibleSubscribers)
        case HostRequestKind.UserInputEvent: Event("user_input.requested", "session.ui.handlePendingUserInput")
        case HostRequestKind.UserInputCallback: Direct("userInput.request")
        case HostRequestKind.ExitPlanModeEvent: Event("exit_plan_mode.requested", "session.ui.handlePendingExitPlanMode")
        case HostRequestKind.ExitPlanModeCallback: Direct("exitPlanMode.request")
        case HostRequestKind.Elicitation: Event("elicitation.requested", "session.ui.handlePendingElicitation")
        case HostRequestKind.Sampling: Event("sampling.requested", "session.ui.handlePendingSampling")
        case HostRequestKind.McpOAuth: Event("mcp.oauth_required", "session.mcp.oauth.handlePendingRequest",
            alternate: "session.mcp.oauth.complete")
        case HostRequestKind.McpHeaderRefresh: Event("mcp.headers_refresh_required", "session.mcp.headers.handlePendingHeadersRefreshRequest")
        case HostRequestKind.ClientCommand: Event("command.execute", "session.commands.handlePendingCommand",
            HostRequestAudience.Owner)
        default: throw ArgumentOutOfRangeException(nameof(kind))
    }

    private func Event(message string, settlement string, audience HostRequestAudience = HostRequestAudience.Subscribers,
                       alternate string? = nil) HostRequestRoute ->
        HostRequestRoute(HostRequestDelivery.BroadcastEvent, message, settlement, audience,
            audience != HostRequestAudience.Owner, alternate)

    private func Direct(message string) HostRequestRoute ->
        HostRequestRoute(HostRequestDelivery.DirectCallback, message, nil, HostRequestAudience.OptedIn, true)
}
