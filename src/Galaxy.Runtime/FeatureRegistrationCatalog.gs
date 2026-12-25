package Galaxy.Runtime

import Galaxy.Runtime.Core
import Galaxy.Runtime.Tools
import System.Collections.Immutable
import System.Text.Json

public shared class FeatureRegistrationCatalog {
    public func CreateRegistry() SeamRegistry {
        let registry = SeamRegistry()
        let sessions = SessionHooks()
        registry.SessionConstruction.Register(sessions)
        registry.SessionControl.Register(sessions)
        registry.NativeSessionExecution.Register(sessions)
        registry.MethodInvocation.Register(sessions)
        registry.LifecycleProvider.Register(sessions)
        registry.HostProtocolEngine.Register(RuntimeCore.CreateStandaloneHostProtocolEngine())
        registry.ExecutionTargets.Register(RuntimeCore.CreateLocalExecutionTarget())
        registry.BuiltinToolCatalog.Register(BuiltinTools())
        registry.Build()
        return registry
    }
}

internal class SessionHooks : ISessionConstruction, ISessionControl, INativeSessionExecution, IMethodInvocation, ILifecycleProvider {
    public prop FeatureId string -> "sessions"
}

internal class BuiltinTools : IBuiltinToolCatalog {
    public prop FeatureId string -> "builtin-tools"

    public func Initialize(isWindows bool, offline bool, editingStyle string, searchName string, customTools bool,
                           requestedTools ImmutableArray[string]) (JsonElement, ImmutableArray[string]) {
        let result = BuiltinToolPlan.Assemble(BuiltinToolFacts(isWindows, offline, editingStyle, searchName,
            customTools, requestedTools))
        return (BuiltinToolPlan.Serialize(result.Tools), result.OfflineRemoved)
    }
}
