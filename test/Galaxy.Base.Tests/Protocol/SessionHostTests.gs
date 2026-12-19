package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Hosting
import System
import System.IO.Pipelines
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class SessionHostTests {
    private let watchdog TimeSpan = TimeSpan.FromSeconds(15)

    @Fact
    public async func StandaloneVocabularyIsTotalAndFallsThrough() Task {
        let routes = SessionHostEffectRouting.Standalone
        let process = RuntimeHost.Process
        await using let engine = process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None)

        CheckDomain(routes, SessionHostEffectDomain.Lifecycle,
            "emit_event exit_plan_mode has_active_background_work managed_plugin_admission managed_plugin_retry permission_request_handler prepare_native_shutdown redeem_permission_recommendation schedule_resolve_command session_management_create session_management_close start_subagent")
        CheckDomain(routes, SessionHostEffectDomain.SessionFs,
            "history_list_rewind_points history_preview_rewind history_rewind session_fs_call workspace_session_diff")
        CheckDomain(routes, SessionHostEffectDomain.Mcp,
            "mcp_elicitation mcp_reconcile_in_memory_bridges mcp_sampling oauth_authorization_url oauth_flow_status oauth_store_read oauth_store_write")
        CheckDomain(routes, SessionHostEffectDomain.Model, "agent_set_prompt model_list_refresh system_prompt_section_transform")
        CheckDomain(routes, SessionHostEffectDomain.Content, "managed_policy")
        CheckDomain(routes, SessionHostEffectDomain.Extensions,
            "canvas_provider_call client_task_cancel external_tool_invoke external_tool_names external_tool_steering_acknowledge external_tool_steering_interrupt workflow_abort workflow_execute workflow_resolve_provider invalidate_plugin_caches plugin_stop_mcp_server")
        CheckDomain(routes, SessionHostEffectDomain.Transport,
            "session_invoke_api_method session_send custom_agent_prompt custom_agent_system_prompt fetch_cli_documentation_help shell_authentication_cancel shell_authentication_request shell_cancel_user_requested shell_end_operation shell_execute_user_requested shell_try_start_operation")
        Assert.Equal(50, routes.Count)
        Assert.Null(routes.Find("execution_target"))
        Assert.Null(routes.Find("EMIT_EVENT"))
        await AssertFallThrough(() -> session.InvokeHostEffectAsync("emit_event", JsonElement.Parse("null"), CancellationToken.None))
        await AssertFallThrough(() -> session.InvokeHostEffectAsync("unknown", JsonElement.Parse("1"), CancellationToken.None))
    }

    @Fact
    public async func OptionalHostCapabilitiesDefaultToNoWorkExceptBoundedDelivery() Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry(), nil)
        await using let engine = process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None)
        let host = process.SessionHost
        let request = SessionHostEffectRequest(session.PublicId, "exit_plan_mode", JsonElement.Parse("{}"))
        Assert.False(host.OwnsNativeCallbackRuntime)
        Assert.Empty(host.LaunchDirectoryGrants)
        Assert.False(session.HostEvents.CanReportIdle)
        Assert.False(host.TryScheduleSignal(session, request))
        Assert.False(host.HasExitPlanModeCallback(session))
        host.EnableExitPlanModeCallback(session)
        Assert.False(host.HasExitPlanModeCallback(session))
        Assert.True(host.BoundsEventDelivery)
        await AssertFallThrough(() -> host.InvokeAsync(session, request, CancellationToken.None))
    }

    @Fact
    public async func ForwardedEffectUsesOnlyTheDeclaredConnectionAndAwaitsItsReply() Task {
        let method = "fixture.prompt"
        let capability = "fixture-capability"
        let effect = "shell_authentication_request"
        let routes = SessionHostEffectRouting.Standalone.WithForward(effect, capability, method)
        let host = StandaloneSessionHost(routes)
        let process = ProcessScope(CallbackRegistry(method), nil, host)
        let route = NativeContractRoute(method, "clientSession", method, true, nil,
            ContractAccess(false, false, false), "stable", "fixture", "public", false)
        await using let engine = process.OpenEngine(LaunchConfiguration(), contract: []NativeContractRoute{route},
            clock: ManualTimeProvider())
        using let first = engine.OpenConnection(authenticated: true)
        using let second = engine.OpenConnection(authenticated: true)
        using let session = engine.OpenSession(CancellationToken.None, owner: first, publicId: "bound")
        using let original = first.FindOwningAttachment(session)!!
        using let alternate = second.AttachSession(session)
        await using let provider = CallbackPeer(first)
        await using let other = CallbackPeer(second)
        let args = JsonElement.Parse("{\"sessionId\":\"spoofed\",\"question\":\"continue?\"}")
        await AssertFallThrough(() -> session.InvokeHostEffectAsync(effect, args, CancellationToken.None))
        host.DeclareCapability(original, capability)
        let pending = session.InvokeHostEffectAsync(effect, args, CancellationToken.None, "test-extension")
        let callback = await provider.ReadAsync(watchdog)
        Assert.Equal(method, callback.GetProperty("method").GetString())
        Assert.Equal("bound", callback.GetProperty("params").GetProperty("sessionId").GetString())
        Assert.Equal("continue?", callback.GetProperty("params").GetProperty("question").GetString())
        Assert.False(callback.GetProperty("params").TryGetProperty("callerExtensionId", out _))
        Assert.False(pending.IsCompleted)
        Assert.True(second.RequestOutput.TryEnqueue(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"method\":\"fixture.barrier\"}")))
        Assert.Equal("fixture.barrier", (await other.ReadAsync(watchdog)).GetProperty("method").GetString())

        host.DeclareCapability(alternate, capability)
        await provider.ReplyAsync(callback, watchdog)
        let result = Assert.IsType[CallbackResult](await pending.WaitAsync(watchdog))
        Assert.True(result.Value.GetBoolean())

        let dismissal = host.SendRequestAsync(original, method, JsonElement.Parse("{}"), CancellationToken.None)
        await provider.ReplyAsync(await provider.ReadAsync(watchdog), watchdog)
        let _ = Assert.IsType[CallbackResult](await dismissal.WaitAsync(watchdog))
        original.Dispose()
        using let _ = first.AttachSession(session)
        let closed = await Assert.ThrowsAsync[StructuredRequestException](() ->
            host.SendRequestAsync(original, method, JsonElement.Parse("{}"), CancellationToken.None))
        Assert.Equal(RequestErrorCode.ConnectionInactive, closed.Error.Code)
    }

    @Fact
    public async func StandaloneServerDrainsBothEventPathsWithOneWorkerLifetime() Task {
        let process = RuntimeHost.Process
        await using let engine = process.OpenEngine(LaunchConfiguration(), clock: ManualTimeProvider())
        using let origin = engine.HostEvents.EnterOrigin()
        using let connection = engine.OpenConnection()
        using let session = engine.OpenSession(CancellationToken.None, owner: connection)
        await using let client = CallbackPeer(connection)
        let payload = JsonElement.Parse("1")
        Assert.True(process.SessionHost.TryPublishHostEvent(process, HostEvent("file_watch", payload, nil, connection)))
        let delivery = SessionDelivery()
        Assert.True(process.SessionHost.TryForwardSessionEvent(session, delivery))
        Assert.Equal("file_watch", (await client.ReadAsync(watchdog)).GetProperty("params").GetProperty("kind").GetString())
        Assert.Same(session, await delivery.HandedOff.WaitAsync(watchdog))
        Assert.True(session.TryPublishHostEvent("task_transition", payload))
        Assert.Equal("task_transition", (await client.ReadAsync(watchdog)).GetProperty("params").GetProperty("kind").GetString())
        Assert.False(engine.HostEvents.Completion.IsCompleted)

        await engine.DisposeAsync().AsTask().WaitAsync(watchdog)
        Assert.True(engine.HostEvents.Completion.IsCompleted)
        Assert.False(process.SessionHost.TryPublishHostEvent(process, HostEvent("file_watch", payload, nil, connection)))
        Assert.False(process.SessionHost.TryForwardSessionEvent(session, SessionDelivery()))
        Assert.False(session.TryPublishHostEvent("task_transition", payload))
    }

    @Fact
    public func EachRequestKindHasOneDeliveryChannel() {
        let broadcast = []string{"external_tool.requested", "permission.requested", "user_input.requested",
            "exit_plan_mode.requested", "elicitation.requested", "sampling.requested", "mcp.oauth_required",
            "mcp.headers_refresh_required", "command.execute"}
        let direct = []string{"userInput.request", "exitPlanMode.request"}
        let kinds = Enum.GetValues[HostRequestKind]()
        Assert.Equal(broadcast.Length + direct.Length, kinds.Length)
        let events = System.Collections.Generic.HashSet[string](broadcast, StringComparer.Ordinal)
        let callbacks = System.Collections.Generic.HashSet[string](direct, StringComparer.Ordinal)
        for kind in kinds {
            let route = HostRequestRouting.Get(kind)
            if route.Delivery == HostRequestDelivery.BroadcastEvent {
                Assert.True(events.Remove(route.Message))
                Assert.NotNull(route.Settlement)
            } else {
                Assert.Equal(HostRequestDelivery.DirectCallback, route.Delivery)
                Assert.True(callbacks.Remove(route.Message))
                Assert.Null(route.Settlement)
            }
        }
        Assert.Empty(events)
        Assert.Empty(callbacks)
    }

    private func CheckDomain(routes SessionHostEffectRouting, domain SessionHostEffectDomain, names string) {
        for name in names.Split(' ') {
            let route = Assert.IsType[FallThroughEffect](routes.Find(name))
            Assert.Equal(domain, route.Domain)
        }
    }

    private async func AssertFallThrough(invoke Func[Task[CallbackReply]]) Task {
        let error = await Assert.ThrowsAsync[StructuredRequestException](() -> invoke())
        Assert.Equal(RequestErrorCode.MethodNotFound, error.Error.Code)
        Assert.Equal("Session host effect not implemented.", error.Error.Message)
    }

    private func CallbackRegistry(method string) SeamRegistry {
        let registry = SeamRegistry()
        let sessions = FixtureHooks()
        registry.SessionConstruction.Register(sessions)
        registry.SessionControl.Register(sessions)
        registry.NativeSessionExecution.Register(sessions)
        registry.MethodInvocation.Register(sessions)
        registry.LifecycleProvider.Register(sessions)
        registry.NativeHandlerRegistrars.Register(CallbackRegistration(method))
        registry.Build()
        return registry
    }

    private class FixtureHooks : ISessionConstruction, ISessionControl, INativeSessionExecution, IMethodInvocation, ILifecycleProvider {
        public prop FeatureId string -> "fixture"
    }

    private class SessionDelivery : ISessionEventDelivery {
        private let signal TaskCompletionSource[SessionScope] =
            TaskCompletionSource[SessionScope](TaskCreationOptions.RunContinuationsAsynchronously)
        internal prop HandedOff Task[SessionScope] -> signal.Task
        public func Handoff(session SessionScope) -> signal.SetResult(session)
    }

    private class CallbackRegistration : INativeHandlerRegistrar {
        private let method string
        public prop FeatureId string -> "fixture"
        internal init(method string) { this.method = method }
        public func RegisterNativeHandlers(registry NativeHandlerRegistry) -> registry.RegisterOutbound("clientSession", method)
    }

    private class CallbackPeer : IAsyncDisposable {
        private let pipe Pipe = Pipe()
        private let frames Channel[ReadOnlyMemory[uint8]] = Channel.CreateUnbounded[ReadOnlyMemory[uint8]]()
        private let connection ConnectionScope
        private let running Task

        internal init(connection ConnectionScope) {
            this.connection = connection
            let sink = InProcessFrameSink(frame -> { let _ = frames.Writer.TryWrite(frame) })
            running = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, sink, connection.Engine.Clock,
                () -> {}, CancellationToken.None)
        }

        internal async func ReadAsync(limit TimeSpan) Task[JsonElement] {
            let frame = await frames.Reader.ReadAsync().AsTask().WaitAsync(limit)
            return JsonElement.Parse(frame.Span)
        }

        internal async func ReplyAsync(request JsonElement, limit TimeSpan) Task {
            let id = request.GetProperty("id").GetInt64()
            let _ = await pipe.Writer.WriteAsync(
                Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":true}\n")).AsTask().WaitAsync(limit)
        }

        public async func DisposeAsync() ValueTask {
            pipe.Writer.Complete()
            try {
                await running.WaitAsync(TimeSpan.FromSeconds(15))
            } catch (OperationCanceledException) {
                if connection.IsOpen() { rethrow }
            }
        }
    }
}
