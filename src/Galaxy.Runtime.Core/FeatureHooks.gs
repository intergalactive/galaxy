package Galaxy.Runtime.Core

import System.Collections.Generic

// Each feature owns a distinct contract, even before its operations land.
public interface IFeatureHook {
    prop FeatureId string { get; }
}

// Optional contract implemented by a feature hook to mark the feature flags
// its built feature consumes (13 §4.5). Only marked flags appear in user-facing lists.
public interface IFeatureFlagConsumer : IFeatureHook {
    prop ConsumedFeatureFlags IReadOnlyList[string] { get; }
}

public interface ISessionConstruction : IFeatureHook { }
public interface ISessionControl : IFeatureHook { }
public interface INativeSessionExecution : IFeatureHook { }
public interface IMethodInvocation : IFeatureHook { }
public interface ILifecycleProvider : IFeatureHook { }

public interface INativeHandlerRegistrar : IFeatureHook { }
public interface IExecutionTarget : IFeatureHook {
    prop Kind string { get; }
}

public interface IHostProtocolEngine : IFeatureHook { }
public interface ICompaction : IFeatureHook { }
public interface ICommandEngine : IFeatureHook { }
public interface IPermissionRouting : IFeatureHook { }
public interface INotificationPayloads : IFeatureHook { }
public interface ILsp : IFeatureHook { }
public interface IToolHandlers : IFeatureHook { }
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
public interface IDiscoveryManagedSettingsProvider : IFeatureHook { }
