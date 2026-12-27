package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic

internal enum RpcDirection { Incoming, Outgoing }

internal class StableSurface {
    internal let Feature string
    internal let Parameters HashSet[string]?
    internal let Result HashSet[string]?

    internal init(feature string, parameters HashSet[string]?, result HashSet[string]?) {
        Feature = feature
        Parameters = parameters
        Result = result
    }
}

internal shared class ProtocolV1 {
    internal func Direction(group string) RpcDirection {
        return if group == "server" || group == "session" { RpcDirection.Incoming } else { RpcDirection.Outgoing }
    }

    // Option-only features and namespaces may be referenced before their first leaf is authored.
    public let FeatureCatalog []string = []string{
        "core", "sendAndWait", "prompts", "replay", "session.github",
        "server", "session", "sessions", "mcp", "providers", "localModels", "models", "host", "hooks",
        "sessionFs", "llmInference", "providerToken", "workflow", "tasks", "canvas", "documentation",
        "model", "extensionLaunchProvider", "network", "installations", "secrets", "agents", "skills",
        "plugins", "extensions", "commands", "sandbox", "managedSettings", "lsp", "automations",
        "codeIndex", "decisions", "remoteGateway", "sessionExport", "sessionIndex", "sessionUsage",
        "session.mcp", "session.canvas", "session.tools", "session.permissions", "session.ui",
        "session.eventLog", "session.model", "session.mode", "session.plan", "session.fleet",
        "session.compaction", "session.history", "session.directory", "session.options", "session.settings",
        "session.plugins", "session.extensions", "session.customizations", "session.commands", "session.skills",
        "session.hooks", "session.lsp", "session.completions", "session.sandbox", "session.usage",
        "session.agents", "session.tasks", "session.workflows", "session.schedules", "session.rewind",
        "session.branches", "session.snapshots", "session.checkpoints", "session.memory", "session.shell",
        "session.codeIndex", "session.decisions"
    }

    public let StableSurfaces Dictionary[(RpcDirection, string), StableSurface] = CreateStableSurfaces()

    internal let InProcessOnly []string = []string{
        "session.mcp.addAgentServer", "session.mcp.awaitPendingToolsChanges", "session.mcp.getAgentTools",
        "session.mcp.getAgentToolsForTurn", "session.mcp.initializeForTurn", "session.mcp.invokeAgentTool",
        "session.mcp.removeManagedServers", "session.mcp.replaceManagedServers", "session.mcp.startServerWithConfig",
        "session.mcp.stopAgentServer", "session.mcp.stopPluginServers"
    }

    private func CreateStableSurfaces() Dictionary[(RpcDirection, string), StableSurface] {
        let surfaces = Dictionary[(RpcDirection, string), StableSurface]()
        let core = StableSurface("core", nil, nil)
        for method in []string{
            "ping", "status.get", "runtime.getSchema", "runtime.shutdown", "models.list",
            "session.detach", "session.destroy", "session.delete",
            "session.list", "session.getMetadata", "session.getLastId", "session.getMessages",
            "session.abort", "session.eventLog.read", "session.eventLog.tail",
            "session.tools.handlePendingToolCall", "session.tools.listPendingRequests",
            "session.tools.set", "session.tools.getCurrentMetadata", "tools.list",
            "session.permissions.handlePendingPermissionRequest", "session.permissions.pendingRequests",
            "sessions.open"
        } {
            surfaces.Add((RpcDirection.Incoming, method), core)
        }
        for method in []string{"session.event", "session.lifecycle", "session.resyncRequired"} {
            surfaces.Add((RpcDirection.Outgoing, method), core)
        }
        surfaces.Add((RpcDirection.Incoming, "$/cancelRequest"), core)
        surfaces.Add((RpcDirection.Outgoing, "$/cancelRequest"), core)
        surfaces.Add((RpcDirection.Incoming, "session.sendAndWait"), StableSurface("sendAndWait", nil, nil))
        let prompts = StableSurface("prompts", nil, nil)
        for method in []string{
            "session.ui.handlePendingUserInput", "session.ui.handlePendingExitPlanMode",
            "session.ui.handlePendingElicitation", "session.eventLog.registerInterest",
            "session.eventLog.releaseInterest"
        } {
            surfaces.Add((RpcDirection.Incoming, method), prompts)
        }
        surfaces.Add((RpcDirection.Outgoing, "userInput.request"), prompts)
        surfaces.Add((RpcDirection.Outgoing, "exitPlanMode.request"), prompts)
        let replay = StableSurface("replay", nil, nil)
        for method in []string{"replay.finish", "replay.scripts.add", "replay.scripts.release", "replay.scripts.remove"} {
            surfaces.Add((RpcDirection.Incoming, method), replay)
        }

        // Only these four surfaces have a partial list of stable top-level members (Table 2).
        let connectParams = HashSet[string](StringComparer.Ordinal) {
            "token", "clientInfo", "supportedTaskKinds", "encodings", "experimental"
        }
        let connectResult = HashSet[string](StringComparer.Ordinal) {
            "ok", "protocolVersion", "version", "taskKinds", "encoding", "framing", "features",
            "contractDigest", "runtimeConfiguration"
        }
        surfaces.Add((RpcDirection.Incoming, "connect"), StableSurface("core", connectParams, connectResult))

        let common = HashSet[string](StringComparer.Ordinal) {
            "sessionId", "clientName", "model", "reasoningEffort", "provider", "providers", "tools",
            "availableTools", "excludedTools", "systemMessage", "workingDirectory", "streaming",
            "permissionMode", "requestPermission", "requestUserInput", "requestExitPlanMode", "requestElicitation",
            "envValueMode", "includeSubAgentStreamingEvents", "traceparent", "tracestate"
        }
        let createParams = HashSet[string](common, StringComparer.Ordinal) { "name" }
        let resumeParams = HashSet[string](common, StringComparer.Ordinal) {
            "allowTranscriptRecovery", "disableResume", "continuePendingWork"
        }
        let sessionResult = HashSet[string](StringComparer.Ordinal) { "sessionId", "sessionDirectory", "sessionConfiguration" }
        surfaces.Add((RpcDirection.Incoming, "session.create"), StableSurface("core", createParams, sessionResult))
        surfaces.Add((RpcDirection.Incoming, "session.resume"), StableSurface("core", resumeParams, sessionResult))

        let sendParams = HashSet[string](StringComparer.Ordinal) {
            "sessionId", "prompt", "displayPrompt", "attachments", "mode", "prepend", "responseFormat",
            "reasoningEffort", "traceparent", "tracestate", "clientTurnId", "wait"
        }
        let sendResult = HashSet[string](StringComparer.Ordinal) { "messageId" }
        surfaces.Add((RpcDirection.Incoming, "session.send"), StableSurface("core", sendParams, sendResult))
        return surfaces
    }

    public let Notifications HashSet[(RpcDirection, string)] = HashSet[(RpcDirection, string)]() {
        (RpcDirection.Outgoing, "session.event"), (RpcDirection.Outgoing, "session.lifecycle"),
        (RpcDirection.Outgoing, "session.resyncRequired"), (RpcDirection.Outgoing, "host.event"),
        (RpcDirection.Incoming, "$/cancelRequest"), (RpcDirection.Outgoing, "$/cancelRequest"),
        (RpcDirection.Incoming, "extension.initialized")
    }

    private let Lifecycle HashSet[string] = HashSet[string](StringComparer.Ordinal) {
        "session.create", "session.resume", "session.detach", "session.destroy", "session.delete",
        "session.list", "session.getMetadata", "session.getLastId", "session.getMessages",
        "connect", "status.get", "session.setForeground"
    }

    private let Callbacks HashSet[string] = HashSet[string](StringComparer.Ordinal) {
        "userInput.request", "exitPlanMode.request", "systemMessage.transform",
        "shellAuthentication.request", "shellAuthentication.cancel", "hooks.invoke"
    }

    private func IsEngineRequest(key (RpcDirection, string)) bool {
        let (direction, method) = key
        return if direction == RpcDirection.Incoming { Lifecycle.Contains(method) } else { Callbacks.Contains(method) }
    }

    public func AllowsEngine(group string, key (RpcDirection, string)) bool {
        let (_, method) = key
        return Notifications.Contains(key) || (IsEngineRequest(key) && (method != "hooks.invoke" || group == "clientSession"))
    }

    public func IsKnownRequest(key (RpcDirection, string)) bool {
        return !Notifications.Contains(key) && (StableSurfaces.ContainsKey(key) || IsEngineRequest(key))
    }

    public func Namespace(group string, path string) string {
        let dot = path.IndexOf('.')
        let first = if dot < 0 { path } else { path.Substring(0, dot) }
        if group == "session" {
            return if dot < 0 { "session" } else { "session.$first" }
        }
        if group == "server" && dot < 0 {
            return "server"
        }
        return first
    }
}
