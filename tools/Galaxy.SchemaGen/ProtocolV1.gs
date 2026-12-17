package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic

internal shared class ProtocolV1 {
    public let StableFeatures Dictionary[string, string] = CreateStableFeatures()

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
        "sessions.open", "session.setForeground"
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
