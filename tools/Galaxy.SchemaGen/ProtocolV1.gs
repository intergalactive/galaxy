package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic

internal shared class ProtocolV1 {
    public let StableFeatures Dictionary[string, string] = CreateStableFeatures()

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
        "session.compaction", "session.history", "session.workspace", "session.options", "session.settings",
        "session.plugins", "session.extensions", "session.customizations", "session.commands", "session.skills",
        "session.hooks", "session.lsp", "session.completions", "session.sandbox", "session.usage",
        "session.agents", "session.tasks", "session.workflows", "session.schedules", "session.rewind",
        "session.branches", "session.snapshots", "session.checkpoints", "session.memory", "session.shell",
        "session.codeIndex", "session.decisions"
    }

    private func CreateStableFeatures() Dictionary[string, string] {
        let features = Dictionary[string, string](StringComparer.Ordinal)
        for method in []string{
            "connect", "ping", "status.get", "runtime.getSchema", "runtime.shutdown", "models.list",
            "session.create", "session.resume", "session.detach", "session.destroy", "session.delete",
            "session.list", "session.getMetadata", "session.getLastId", "session.getMessages",
            "session.send", "session.abort", "session.eventLog.read", "session.eventLog.tail",
            "session.tools.handlePendingToolCall", "session.tools.listPendingRequests",
            "session.permissions.handlePendingPermissionRequest", "session.permissions.pendingRequests",
            "sessions.open", "session.event", "session.lifecycle", "session.resyncRequired", "$/cancelRequest"
        } {
            features.Add(method, "core")
        }
        features.Add("session.sendAndWait", "sendAndWait")
        for method in []string{
            "session.ui.handlePendingUserInput", "session.ui.handlePendingExitPlanMode",
            "session.ui.handlePendingElicitation", "session.eventLog.registerInterest",
            "session.eventLog.releaseInterest", "userInput.request", "exitPlanMode.request"
        } {
            features.Add(method, "prompts")
        }
        for method in []string{"replay.finish", "replay.scripts.add", "replay.scripts.release", "replay.scripts.remove"} {
            features.Add(method, "replay")
        }
        return features
    }

    public let Notifications HashSet[string] = HashSet[string](StringComparer.Ordinal) {
        "session.event", "session.lifecycle", "session.resyncRequired",
        "host.event", "$/cancelRequest", "extension.initialized"
    }

    private let Lifecycle HashSet[string] = HashSet[string](StringComparer.Ordinal) {
        "session.create", "session.resume", "session.detach", "session.destroy", "session.delete",
        "session.list", "session.getMetadata", "session.getLastId", "session.getMessages",
        "status.get", "session.setForeground"
    }

    private let Callbacks HashSet[string] = HashSet[string](StringComparer.Ordinal) {
        "userInput.request", "exitPlanMode.request", "systemMessage.transform",
        "shellAuthentication.request", "shellAuthentication.cancel", "hooks.invoke"
    }

    public func AllowsEngine(group string, method string) bool {
        if Notifications.Contains(method) {
            return true
        }
        if group == "session" || group == "server" {
            return Lifecycle.Contains(method)
        }
        return Callbacks.Contains(method) && (method != "hooks.invoke" || group == "clientSession")
    }

    public func IsKnownRequest(method string) bool {
        return !Notifications.Contains(method) &&
            (StableFeatures.ContainsKey(method) || Lifecycle.Contains(method) || Callbacks.Contains(method))
    }

    private let CreateAndResumeParams HashSet[string] = HashSet[string](StringComparer.Ordinal) {
        "sessionId", "clientName", "model", "reasoningEffort", "provider", "providers", "tools",
        "availableTools", "excludedTools", "systemMessage", "workingDirectory", "streaming",
        "permissionMode", "requestPermission", "requestUserInput", "requestExitPlanMode", "requestElicitation",
        "envValueMode", "includeSubAgentStreamingEvents", "traceparent", "tracestate"
    }

    private let SendParams HashSet[string] = HashSet[string](StringComparer.Ordinal) {
        "sessionId", "prompt", "displayPrompt", "attachments", "mode", "prepend", "responseFormat",
        "reasoningEffort", "traceparent", "tracestate", "clientTurnId", "wait"
    }

    private let ConnectParams HashSet[string] = HashSet[string](StringComparer.Ordinal) {
        "token", "clientInfo", "supportedTaskKinds", "encodings", "experimental"
    }

    private let ConnectResult HashSet[string] = HashSet[string](StringComparer.Ordinal) {
        "ok", "protocolVersion", "version", "taskKinds", "encoding", "framing", "features",
        "contractDigest", "runtimeConfiguration"
    }

    // Table 2 governs the top-level members of these four surfaces only.
    public func StableMember(method string, part string, name string) bool? {
        if part == "result" {
            return switch method {
                case "connect": ConnectResult.Contains(name)
                case "session.create" or "session.resume": name == "sessionId" || name == "workspacePath" || name == "sessionConfiguration"
                case "session.send": name == "messageId"
                default: nil
            }
        }
        return switch method {
            case "connect": ConnectParams.Contains(name)
            case "session.create": CreateAndResumeParams.Contains(name) || name == "name"
            case "session.resume": CreateAndResumeParams.Contains(name) || name == "allowTranscriptRecovery" ||
                                   name == "disableResume" || name == "continuePendingWork"
            case "session.send": SendParams.Contains(name)
            default: nil
        }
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
