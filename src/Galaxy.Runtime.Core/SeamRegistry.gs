package Galaxy.Runtime.Core

import System.Collections.Generic
import System.Collections.Immutable

public class SeamRegistry {
    private let state RegistrationState = RegistrationState()

    public let SessionConstruction SingleRequired[ISessionConstruction]
    public let SessionControl SingleRequired[ISessionControl]
    public let NativeSessionExecution SingleRequired[INativeSessionExecution]
    public let MethodInvocation SingleRequired[IMethodInvocation]
    public let LifecycleProvider SingleRequired[ILifecycleProvider]

    public let NativeHandlerRegistrars Many[INativeHandlerRegistrar]
    public let ExecutionTargets Many[IExecutionTarget]

    public let HostProtocolEngine SingleOptional[IHostProtocolEngine]
    public let Compaction SingleOptional[ICompaction]
    public let CommandEngine SingleOptional[ICommandEngine]
    public let PermissionRouting SingleOptional[IPermissionRouting]
    public let NotificationPayloads SingleOptional[INotificationPayloads]
    public let Lsp SingleOptional[ILsp]
    public let ToolHandlers SingleOptional[IToolHandlers]
    public let TurnToolPhase SingleOptional[ITurnToolPhaseFactory]
    public let Vcs SingleOptional[IVcs]
    public let Prompts SingleOptional[IPrompts]
    public let Media SingleOptional[IMedia]
    public let SubagentOrchestration SingleOptional[ISubagentOrchestration]
    public let Autopilot SingleOptional[IAutopilot]
    public let Telemetry SingleOptional[ITelemetry]
    public let ProcessAssurance SingleOptional[IProcessAssurance]
    public let StandaloneLogging SingleOptional[IStandaloneLogging]
    public let McpOAuth SingleOptional[IMcpOAuth]
    public let MaterializedPluginInstaller SingleOptional[IMaterializedPluginInstaller]
    public let ModelList SingleOptional[IModelList]
    public let ModelReplay SingleOptional[IModelReplayFactory]
    public let AhpLauncher SingleOptional[IAhpLauncher]
    public let CatalogReader SingleOptional[ICatalogReader]
    public let DiscoveryManagedSettingsProvider SingleOptional[IDiscoveryManagedSettingsProvider]
    public let RepositorySettingsReader SingleOptional[IRepositorySettingsReader]

    public init() {
        SessionConstruction = SingleRequired[ISessionConstruction](state, "SessionConstruction")
        SessionControl = SingleRequired[ISessionControl](state, "SessionControl")
        NativeSessionExecution = SingleRequired[INativeSessionExecution](state, "NativeSessionExecution")
        MethodInvocation = SingleRequired[IMethodInvocation](state, "MethodInvocation")
        LifecycleProvider = SingleRequired[ILifecycleProvider](state, "LifecycleProvider")

        NativeHandlerRegistrars = Many[INativeHandlerRegistrar](state, "NativeHandlerRegistrars", nil)
        ExecutionTargets = Many[IExecutionTarget](state, "ExecutionTargets", target -> target.Kind)

        HostProtocolEngine = SingleOptional[IHostProtocolEngine](state, "HostProtocolEngine")
        Compaction = SingleOptional[ICompaction](state, "Compaction")
        CommandEngine = SingleOptional[ICommandEngine](state, "CommandEngine")
        PermissionRouting = SingleOptional[IPermissionRouting](state, "PermissionRouting")
        NotificationPayloads = SingleOptional[INotificationPayloads](state, "NotificationPayloads")
        Lsp = SingleOptional[ILsp](state, "Lsp")
        ToolHandlers = SingleOptional[IToolHandlers](state, "ToolHandlers")
        TurnToolPhase = SingleOptional[ITurnToolPhaseFactory](state, "TurnToolPhase")
        Vcs = SingleOptional[IVcs](state, "Vcs")
        Prompts = SingleOptional[IPrompts](state, "Prompts")
        Media = SingleOptional[IMedia](state, "Media")
        SubagentOrchestration = SingleOptional[ISubagentOrchestration](state, "SubagentOrchestration")
        Autopilot = SingleOptional[IAutopilot](state, "Autopilot")
        Telemetry = SingleOptional[ITelemetry](state, "Telemetry")
        ProcessAssurance = SingleOptional[IProcessAssurance](state, "ProcessAssurance")
        StandaloneLogging = SingleOptional[IStandaloneLogging](state, "StandaloneLogging")
        McpOAuth = SingleOptional[IMcpOAuth](state, "McpOAuth")
        MaterializedPluginInstaller = SingleOptional[IMaterializedPluginInstaller](state, "MaterializedPluginInstaller")
        ModelList = SingleOptional[IModelList](state, "ModelList")
        ModelReplay = SingleOptional[IModelReplayFactory](state, "ModelReplay")
        AhpLauncher = SingleOptional[IAhpLauncher](state, "AhpLauncher")
        CatalogReader = SingleOptional[ICatalogReader](state, "CatalogReader")
        DiscoveryManagedSettingsProvider = SingleOptional[IDiscoveryManagedSettingsProvider](state, "DiscoveryManagedSettingsProvider")
        RepositorySettingsReader = SingleOptional[IRepositorySettingsReader](state, "RepositorySettingsReader")
    }

    public func Build() -> state.Build()

    public func MarkedFlags() ImmutableArray[FeatureFlagDefinition] {
        state.RequireBuilt()
        return state.MarkedFlags
    }

    public func Registrations() IReadOnlyList[string] {
        state.RequireBuilt()
        return state.Registrations.AsReadOnly()
    }

    public func LookupExecutionTarget(kind string) SeamLookupResult[IExecutionTarget] {
        for target in ExecutionTargets.Lookup() {
            if target.Kind == kind {
                return SeamLookupResult[IExecutionTarget]("ExecutionTargets", Binding[IExecutionTarget](target))
            }
        }
        return SeamLookupResult[IExecutionTarget]("ExecutionTargets", nil, -32602)
    }
}
