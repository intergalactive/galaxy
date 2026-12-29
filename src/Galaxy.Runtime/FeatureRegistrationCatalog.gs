package Galaxy.Runtime

import Galaxy.Runtime.Core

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
        registry.TurnToolPhase.Register(RuntimeTurnToolPhaseFactory())
        registry.ExecutionTargets.Register(RuntimeCore.CreateLocalExecutionTarget())
        registry.ModelReplay.Register(ReplayTransportFactory())
        registry.Build()
        return registry
    }
}

internal class SessionHooks : ISessionConstruction, ISessionControl, INativeSessionExecution, IMethodInvocation, ILifecycleProvider {
    public prop FeatureId string -> "sessions"
}
