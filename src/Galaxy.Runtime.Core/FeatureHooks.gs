package Galaxy.Runtime.Core

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Collections.Immutable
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
public interface ICompaction : IFeatureHook { }
public interface ICommandEngine : IFeatureHook { }
public interface IPermissionRouting : IFeatureHook { }
public interface INotificationPayloads : IFeatureHook { }
public interface ILsp : IFeatureHook { }
public data class SessionToolFacts(IsWindows bool, Offline bool, EditingStyle string, SearchName string,
                                   CustomTools bool, RequestedTools ImmutableArray[string])
public data class SessionBuiltinTools(Definitions JsonElement, OfflineRemoved ImmutableArray[string])
public interface IBuiltinToolCatalog : IFeatureHook {
    func Initialize(facts SessionToolFacts) SessionBuiltinTools;
}
public interface IToolHandlers : IFeatureHook {
    func ValidateSessionTools(available IReadOnlyList[string], excluded IReadOnlyList[string], external JsonElement);
    func BuildSessionToolSurface(sessionId string, available IReadOnlyList[string], excluded IReadOnlyList[string],
                                 external JsonElement) IReadOnlyList[string];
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
