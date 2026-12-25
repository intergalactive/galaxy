package Galaxy.Architecture.Tests

import Galaxy.Runtime
import Galaxy.Runtime.Core
import System
import System.Threading
import System.Threading.Tasks
import Xunit

public class SeamRegistryTests {
    private class Hooks : ISessionConstruction, ISessionControl, INativeSessionExecution, IMethodInvocation,
                          ILifecycleProvider, ICompaction, INativeHandlerRegistrar, IExecutionTarget {
        private let id string

        public init(id string) {
            this.id = id
        }

        public prop FeatureId string -> id
        public prop Kind string -> id
        public func RegisterNativeHandlers(registry NativeHandlerRegistry) { }
        public func Files(descriptor ExecutionTargetDescriptor) IWorkspaceFiles -> throw NotSupportedException()
        public func SpawnAsync(descriptor ExecutionTargetDescriptor, request ExecutionSpawn,
                               launchers ExecutionLaunchers, token CancellationToken) Task[IExecutionProcess] ->
            throw NotSupportedException()
    }

    private func RequiredExcept(omit string) SeamRegistry {
        let registry = SeamRegistry()
        let provider = Hooks("required")
        if omit != "SessionConstruction" { registry.SessionConstruction.Register(provider) }
        if omit != "SessionControl" { registry.SessionControl.Register(provider) }
        if omit != "NativeSessionExecution" { registry.NativeSessionExecution.Register(provider) }
        if omit != "MethodInvocation" { registry.MethodInvocation.Register(provider) }
        if omit != "LifecycleProvider" { registry.LifecycleProvider.Register(provider) }
        return registry
    }

    @Theory
    @InlineData("SessionConstruction")
    @InlineData("SessionControl")
    @InlineData("NativeSessionExecution")
    @InlineData("MethodInvocation")
    @InlineData("LifecycleProvider")
    public func MissingRequiredSeamFailsStartupByName(name string) {
        let registry = RequiredExcept(name)
        let error = Assert.Throws[MissingRequiredSeamException](() -> registry.Build())
        Assert.Equal("Missing required seams: $name", error.Message)
        let _ = Assert.Throws[InvalidOperationException](() -> registry.Compaction.Lookup())
    }

    @Fact
    public func StartupReportsAllMissingSeamsTogether() {
        let registry = SeamRegistry()
        let error = Assert.Throws[MissingRequiredSeamException](() -> registry.Build())
        Assert.Equal("Missing required seams: SessionConstruction, SessionControl, NativeSessionExecution, MethodInvocation, LifecycleProvider", error.Message)
    }

    @Fact
    public func AbsentOptionalHooksAreExplicitlyCompiledOut() {
        let registry = RequiredExcept("")
        registry.Build()
        CompiledOut("HostProtocolEngine", registry.HostProtocolEngine.Lookup())
        CompiledOut("Compaction", registry.Compaction.Lookup())
        CompiledOut("CommandEngine", registry.CommandEngine.Lookup())
        CompiledOut("PermissionRouting", registry.PermissionRouting.Lookup())
        CompiledOut("NotificationPayloads", registry.NotificationPayloads.Lookup())
        CompiledOut("Lsp", registry.Lsp.Lookup())
        CompiledOut("BuiltinToolCatalog", registry.BuiltinToolCatalog.Lookup())
        CompiledOut("ToolHandlers", registry.ToolHandlers.Lookup())
        CompiledOut("Vcs", registry.Vcs.Lookup())
        CompiledOut("Prompts", registry.Prompts.Lookup())
        CompiledOut("Media", registry.Media.Lookup())
        CompiledOut("SubagentOrchestration", registry.SubagentOrchestration.Lookup())
        CompiledOut("Autopilot", registry.Autopilot.Lookup())
        CompiledOut("Telemetry", registry.Telemetry.Lookup())
        CompiledOut("ProcessAssurance", registry.ProcessAssurance.Lookup())
        CompiledOut("StandaloneLogging", registry.StandaloneLogging.Lookup())
        CompiledOut("McpOAuth", registry.McpOAuth.Lookup())
        CompiledOut("MaterializedPluginInstaller", registry.MaterializedPluginInstaller.Lookup())
        CompiledOut("ModelList", registry.ModelList.Lookup())
        CompiledOut("AhpLauncher", registry.AhpLauncher.Lookup())
        CompiledOut("CatalogReader", registry.CatalogReader.Lookup())
        CompiledOut("DiscoveryManagedSettingsProvider", registry.DiscoveryManagedSettingsProvider.Lookup())
        CompiledOut("RepositorySettingsReader", registry.RepositorySettingsReader.Lookup())
    }

    private func CompiledOut[T](name string, result SeamLookupResult[T]) {
        Assert.Equal(name, result.SeamName)
        Assert.True(result.IsCompiledOut, name)
        let _ = Assert.Throws[InvalidOperationException](() -> { let _ = result.Provider })
    }

    @Fact
    public func EmptyManyHooksAndUnknownTargetAreDefined() {
        let registry = FeatureRegistrationCatalog.CreateRegistry()
        Assert.Equal(0, registry.NativeHandlerRegistrars.Lookup().Count)
        Assert.Equal("local", Assert.Single(registry.ExecutionTargets.Lookup()).Kind)
        let missing = registry.LookupExecutionTarget("container")
        CompiledOut("ExecutionTargets", missing)
        Assert.Equal(-32602, missing.ErrorCode!!)
    }

    @Fact
    public func TypedLookupsReturnRegisteredHooksInOrderAndFreezeAtStartup() {
        let registry = RequiredExcept("SessionControl")
        let first = Hooks("first")
        let second = Hooks("second")
        registry.SessionControl.Register(first)
        registry.Compaction.Register(second)
        registry.NativeHandlerRegistrars.Register(first)
        registry.NativeHandlerRegistrars.Register(second)
        registry.ExecutionTargets.Register(first)
        registry.ExecutionTargets.Register(second)
        let _ = Assert.Throws[InvalidOperationException](() -> registry.SessionControl.Register(second))
        let _ = Assert.Throws[InvalidOperationException](() -> registry.Compaction.Register(first))
        let _ = Assert.Throws[InvalidOperationException](() -> registry.ExecutionTargets.Register(Hooks("first")))
        registry.Build()
        Assert.Same(first, registry.SessionControl.Lookup())
        Assert.Same(second, registry.Compaction.Lookup().Provider)
        Assert.Same(first, registry.NativeHandlerRegistrars.Lookup()[0])
        Assert.Same(second, registry.NativeHandlerRegistrars.Lookup()[1])
        Assert.Same(second, registry.LookupExecutionTarget("second").Provider)
        Assert.True(registry.LookupExecutionTarget("other").IsCompiledOut)
        let _ = Assert.Throws[InvalidOperationException](() -> registry.NativeHandlerRegistrars.Register(first))
    }
}
