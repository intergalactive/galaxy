package Galaxy.Runtime

import Galaxy.Runtime.Core
import Galaxy.Runtime.Tools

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

    public func Initialize(facts SessionToolFacts) SessionBuiltinTools {
        let result = BuiltinToolPlan.Assemble(BuiltinToolFacts(facts.IsWindows, facts.Offline, facts.EditingStyle,
            facts.SearchName, facts.CustomTools, facts.RequestedTools))
        return SessionBuiltinTools(BuiltinToolPlan.Serialize(result.Tools), result.OfflineRemoved)
    }
}
