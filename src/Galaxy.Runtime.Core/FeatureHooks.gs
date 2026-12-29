package Galaxy.Runtime.Core

import Galaxy.Contracts
import Galaxy.Base.Tools
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

// Each feature owns a distinct contract, even before its operations land.
public interface IFeatureHook {
    prop FeatureId string { get; }
}

public interface IFeatureFlagConsumer : IFeatureHook {
    prop ConsumedFlags IEnumerable[string] { get; }
}

public interface ISessionConstruction : IFeatureHook { }
public interface ISessionControl : IFeatureHook { }
public interface INativeSessionExecution : IFeatureHook { }
public interface IMethodInvocation : IFeatureHook { }
public interface ILifecycleProvider : IFeatureHook { }

public interface INativeHandlerRegistrar : IFeatureHook {
    func RegisterNativeHandlers(registry NativeHandlerRegistry);
}
public interface IExecutionTarget : IFeatureHook {
    prop Kind string { get; }
    func Files(descriptor ExecutionTargetDescriptor) IWorkspaceFiles;
    // The leaf owns a launch until it returns successfully. A failed launch must clean up its tree.
    func SpawnAsync(descriptor ExecutionTargetDescriptor, request ExecutionSpawn,
                    launchers ExecutionLaunchers, token CancellationToken) Task[IExecutionProcess];
}

public interface IHostProtocolEngine : IFeatureHook {
    func CreateSessionHost() SessionHost;
}
public interface ITurnToolPhaseFactory : IFeatureHook {
    func Create(clock TimeProvider) ITurnToolPhase;
}
public interface ICompaction : IFeatureHook { }
public interface ICommandEngine : IFeatureHook { }
public interface IPermissionRouting : IFeatureHook { }
public interface INotificationPayloads : IFeatureHook { }
public interface ILsp : IFeatureHook { }
public interface IToolHandlers : IFeatureHook {
    func ValidateSessionTools(available IReadOnlyList[string], excluded IReadOnlyList[string], external JsonElement);
    // Supplies current ordered MCP candidates: name, server, serverTool, optional serverDisplayName, and wire definition.
    // The runtime requests all MCP candidates and applies the session's exact policy itself.
    func BuildSessionToolSurface(sessionId string, available IReadOnlyList[string], excluded IReadOnlyList[string],
                                 external JsonElement) JsonElement;
}
public interface IVcs : IFeatureHook { }
public interface IPrompts : IFeatureHook { }
public interface IMedia : IFeatureHook { }
public interface ISubagentOrchestration : IFeatureHook { }
public interface IAutopilot : IFeatureHook { }
public interface ITelemetry : IFeatureHook { }
public interface IProcessAssurance : IFeatureHook { }
public interface IStandaloneLogging : IFeatureHook { }
public interface IMcpOAuth : IFeatureHook { }
public interface IMaterializedPluginInstaller : IFeatureHook { }
public interface IModelList : IFeatureHook { }
public interface IAhpLauncher : IFeatureHook { }
public interface ICatalogReader : IFeatureHook { }
public interface IDiscoveryManagedSettingsProvider : IFeatureHook {
    func ReadSettings() (JsonElement?, IReadOnlyList[ManagedPolicySource]);
}

public interface IRepositorySettingsReader : IFeatureHook {
    // Missing files return nil. Read at most maximumBytes + 1 bytes, including the oversize sentinel.
    func ReadSettings(path string, maximumBytes int32) ReadOnlyMemory[uint8]?;
}
