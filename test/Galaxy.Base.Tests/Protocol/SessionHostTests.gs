package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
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
            "exit_plan_mode has_active_background_work managed_plugin_admission managed_plugin_retry permission_request_handler prepare_native_shutdown redeem_permission_recommendation schedule_resolve_command session_management_create session_management_close start_subagent")
        CheckDomain(routes, SessionHostEffectDomain.SessionFs,
            "history_list_rewind_points history_preview_rewind history_rewind session_fs_call session_directory_diff")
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
        Assert.Equal(SessionHostEffectDomain.Lifecycle, Assert.IsAssignableFrom[NativeEffect](routes.Find("emit_event")).Domain)
        let error = await AssertFallThrough(() -> session.InvokeHostEffectAsync("exit_plan_mode", JsonElement.Parse("null"), CancellationToken.None))
        Assert.Equal(InterfaceStrings.Format("S02-022"), error.Message)
        await AssertFallThrough(() -> session.InvokeHostEffectAsync("unknown", JsonElement.Parse("1"), CancellationToken.None))
    }

    @Fact
    public async func HostEmitRepairsLoneSurrogatesAndForwardingJoinsTheOriginalPublication() Task {
        let process = RuntimeHost.Process
        await using let engine = process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None, publicId: "bridge", suppressStart: true)
        let route = session.Route!!
        using let subscription = route.Events.SubscribeRecorded()
        let args = JsonElement.Parse("{\"sessionId\":\"bridge\",\"eventType\":\"session.info\",\"data\":{\"infoType\":\"test\",\"message\":\"\\uD800\\uD83D\\uDE00\\\\uDC00\"}}")
        let first = Assert.IsType[CallbackResult](await session.InvokeHostEffectAsync("emit_event", args, CancellationToken.None))
        let record = Assert.Single(route.Events.Tail(1))
        let second = Assert.IsType[CallbackResult](await session.InvokeHostEffectAsync("emit_event", args, CancellationToken.None))
        let secondRecord = Assert.Single(route.Events.Tail(1))
        let forwarded = Assert.IsType[CallbackResult](await session.InvokeHostEffectAsync("emit_event", args, CancellationToken.None,
            recordedEvent: record))
        await engine.Routes.DrainEventsAsync(route.Key).WaitAsync(watchdog)
        Assert.Equal(2, route.Events.Tail(3).Length)
        Assert.NotEqual(record.Id, secondRecord.Id)
        Assert.Equal(1, first.Value.GetPropertyCount())
        Assert.Equal(1, second.Value.GetPropertyCount())
        Assert.Equal(record.Id, first.Value.GetProperty("id").GetString())
        Assert.Equal(secondRecord.Id, second.Value.GetProperty("id").GetString())
        Assert.Equal(record.Id, forwarded.Value.GetProperty("id").GetString())
        Assert.Same(record, await subscription.Reader.ReadAsync().AsTask().WaitAsync(watchdog))
        Assert.Same(secondRecord, await subscription.Reader.ReadAsync().AsTask().WaitAsync(watchdog))
        Assert.False(subscription.Reader.TryRead(out _))
        Assert.Equal("�😀\\uDC00", record.Snapshot().Data.GetProperty("message").GetString())

        let resume = JsonElement.Parse("{\"sessionId\":\"bridge\",\"eventType\":\"session.resume\",\"data\":{\"resumeTime\":\"2026-12-22T06:00:00Z\",\"eventCount\":1,\"selectedModel\":\"spoof\",\"providerId\":\"spoof\",\"reasoningEffortModel\":\"spoof\",\"reasoningEffortManaged\":true,\"contextTierManaged\":true,\"sessionWasActive\":true}}")
        let _ = await session.InvokeHostEffectAsync("emit_event", resume, CancellationToken.None)
        let retained = Assert.Single(route.Events.Tail(1)).Snapshot().Data
        Assert.Equal(1, retained.GetProperty("eventCount").GetInt32())
        for field in []string{"selectedModel", "providerId", "reasoningEffortModel",
            "reasoningEffortManaged", "contextTierManaged", "sessionWasActive"} {
            Assert.False(retained.TryGetProperty(field, out _))
        }
        let change = JsonElement.Parse("{\"sessionId\":\"bridge\",\"eventType\":\"session.model_change\",\"data\":{\"newModel\":\"spoof\"}}")
        let error = await Assert.ThrowsAsync[StructuredRequestException](
            () -> session.InvokeHostEffectAsync("emit_event", change, CancellationToken.None))
        Assert.Equal(RequestErrorCode.InvalidParams, error.Error.Code)
        Assert.Equal("session.resume", Assert.Single(route.Events.Tail(1)).Type)
    }

    @Theory
    @InlineData("bridge-errors", "", "{}", false)
    @InlineData("bridge-errors", "test.event", "[]", false)
    @InlineData("bridge-errors", "test.event", "{}", true)
    @InlineData("missing", "test.event", "{}", false)
    public async func InvalidHostEmitsDoNotRecord(sessionId string, eventType string, data string, extension bool) Task {
        await using let engine = RuntimeHost.Process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None, publicId: "bridge-errors")
        let core = session.Route!!.Events
        let args = JsonElement.Parse("{\"sessionId\":\"$sessionId\",\"eventType\":\"$eventType\",\"data\":$data}")
        let error = await Assert.ThrowsAsync[StructuredRequestException](() ->
            session.InvokeHostEffectAsync("emit_event", args, CancellationToken.None,
                if extension { "extension" } else { nil }))
        if sessionId == "missing" {
            let expected = SessionPreparation.UnknownSession("emit_event", sessionId)
            Assert.Equal(expected.Code, error.Error.Code)
            Assert.Equal(expected.Message, error.Error.Message)
        } else {
            Assert.Equal(RequestErrorCode.InvalidParams, error.Error.Code)
        }
        Assert.Equal("session.start", Assert.Single(core.Tail(2)).Type)
        Assert.Empty(core.TailEphemeral())
    }

    @Fact
    public async func RawHostEmitAfterOpenCancellationReturnsUnknownSessionWithoutRecording() Task {
        using let openCancellation = CancellationTokenSource()
        await using let engine = RuntimeHost.Process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(openCancellation.Token, publicId: "cancelled-bridge", suppressStart: true)
        let core = session.Route!!.Events
        let args = JsonElement.Parse("{\"sessionId\":\"cancelled-bridge\",\"eventType\":\"test.event\",\"data\":{}}")

        await openCancellation.CancelAsync()

        let error = await Assert.ThrowsAsync[StructuredRequestException](
            () -> session.InvokeHostEffectAsync("emit_event", args, CancellationToken.None))
        let expected = SessionPreparation.UnknownSession("emit_event", session.PublicId)
        Assert.Equal(expected.Code, error.Error.Code)
        Assert.Equal(expected.Message, error.Error.Message)
        Assert.Empty(core.Tail(1))
        Assert.Empty(core.TailEphemeral())
    }

    @Fact
    public async func RecordedHostForwardAfterOpenCancellationReturnsOriginalId() Task {
        using let openCancellation = CancellationTokenSource()
        await using let engine = RuntimeHost.Process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(openCancellation.Token, publicId: "cancelled-forward")
        let record = Assert.Single(session.Route!!.Events.Tail(1))

        await openCancellation.CancelAsync()

        let reply = await session.InvokeHostEffectAsync("emit_event", JsonElement.Parse("null"), CancellationToken.None,
            recordedEvent: record)
        Assert.Equal(record.Id, Assert.IsType[CallbackResult](reply).Value.GetProperty("id").GetString())
        Assert.Same(record, Assert.Single(session.Route!!.Events.Tail(2)))
    }

    @Fact
    public async func ExtensionCustomNotificationReturnsItsEphemeralRecordId() Task {
        await using let engine = RuntimeHost.Process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None, publicId: "extension-bridge")
        let args = JsonElement.Parse("{\"sessionId\":\"extension-bridge\",\"eventType\":\"session.custom_notification\",\"data\":{}}")
        let result = Assert.IsType[CallbackResult](await session.InvokeHostEffectAsync("emit_event", args, CancellationToken.None,
            "extension"))
        let core = session.Route!!.Events
        let record = Assert.Single(core.TailEphemeral())
        Assert.Equal("session.start", Assert.Single(core.Tail(2)).Type)
        Assert.Equal("session.custom_notification", record.Type)
        Assert.Equal(record.Id, result.Value.GetProperty("id").GetString())
    }

    @Fact
    public async func OptionalHostCapabilitiesDefaultToNoWorkExceptBoundedDelivery() Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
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
    public async func ProcessUsesTheRegisteredHostProtocolEngine() Task {
        let host = FixtureHost()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(RegisteredEngine(host)))
        await using let engine = process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None, publicId: "from-seam")
        let reply = await session.InvokeHostEffectAsync("emit_event", JsonElement.Parse("null"), CancellationToken.None)
        Assert.Equal("from-seam", Assert.IsType[CallbackResult](reply).Value.GetString())
        Assert.Same(host, process.SessionHost)
    }

    @Fact
    public async func EngineRequestsUseCallbackCorrelationButEngineNotificationsDoNot() Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry(
            registrar: CallbackRegistration([]string{"userInput.request"})))
        await using let engine = process.OpenEngine(LaunchConfiguration(), contract: []NativeContractRoute{
            EngineRoute("userInput.request", stability: "experimental"),
            EngineRoute("host.event", "clientGlobal")
        }, clock: ManualTimeProvider())
        using let connection = engine.OpenConnection(authenticated: true)
        using let session = engine.OpenSession(CancellationToken.None, owner: connection, publicId: "bound")
        let attachment = connection.FindOwningAttachment(session)!!
        await using let peer = CallbackPeer(connection)
        let args = JsonElement.Parse("{}")
        let rejected = await Assert.ThrowsAsync[StructuredRequestException](() ->
            process.SessionHost.SendRequestAsync(attachment, "host.event", args, CancellationToken.None))
        Assert.Equal(RequestErrorCode.MethodNotFound, rejected.Error.Code)
        let notEnabled = await Assert.ThrowsAsync[StructuredRequestException](() ->
            process.SessionHost.SendPromptAsync(attachment, HostRequestKind.UserInput, args, CancellationToken.None))
        Assert.Equal(RequestErrorCode.ExperimentalNotEnabled, notEnabled.Error.Code)
        connection.RecordClient(nil, false, true)
        let pending = process.SessionHost.SendPromptAsync(attachment, HostRequestKind.UserInput,
            args, CancellationToken.None)
        let frame = await peer.ReadAsync(watchdog)
        Assert.Equal("userInput.request", frame.GetProperty("method").GetString())
        Assert.Equal("bound", frame.GetProperty("params").GetProperty("sessionId").GetString())
        Assert.Equal(1L, frame.GetProperty("id").GetInt64())
        Assert.False(pending.IsCompleted)
        await peer.ReplyAsync(frame, watchdog)
        Assert.True(Assert.IsType[CallbackResult](await pending.WaitAsync(watchdog)).Value.GetBoolean())
    }

    @Fact
    public async func DispatchedCallbackRefreshesSessionActivity() Task {
        let clock = ManualTimeProvider()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(
            registrar: CallbackRegistration([]string{"userInput.request"})))
        await using let engine = process.OpenEngine(LaunchConfiguration(sessionIdleTimeout: TimeSpan.FromSeconds(30.0)),
            contract: []NativeContractRoute{EngineRoute("userInput.request", stability: "experimental")}, clock: clock)
        using let connection = engine.OpenConnection(authenticated: true)
        using let session = engine.OpenSession(CancellationToken.None, owner: connection, publicId: "bound")
        let attachment = connection.FindOwningAttachment(session)!!
        await using let peer = CallbackPeer(connection)
        connection.RecordClient(nil, false, true)
        clock.Advance(TimeSpan.FromSeconds(29.0))
        let pending = process.SessionHost.SendPromptAsync(attachment, HostRequestKind.UserInput,
            JsonElement.Parse("{}"), CancellationToken.None)
        let frame = await peer.ReadAsync(watchdog)
        Assert.Equal(TimeSpan.Zero, clock.GetElapsedTime(session.LastActivity))
        clock.Advance(TimeSpan.FromSeconds(1.0))
        await engine.IdleSweep!!.LastSweep.WaitAsync(watchdog)
        Assert.False(session.IsClosing)
        await peer.ReplyAsync(frame, watchdog)
        let _ = await pending.WaitAsync(watchdog)
    }

    @Fact
    public async func SealedWriterRejectsPromptBeforeCleanupSettlesQueuedCallbacks() Task {
        let method = "userInput.request"
        let process = ProcessScope(HostScopeFixture.CreateRegistry(registrar: CallbackRegistration([]string{method})))
        let cleanupStarted = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseCleanup = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let hooks = RequestPipelineHooks{OnConnectionClose: (_, _) -> {
            cleanupStarted.SetResult()
            return releaseCleanup.Task
        }}
        await using let engine = process.OpenEngine(LaunchConfiguration(), contract: []NativeContractRoute{EngineRoute(method)},
            clock: ManualTimeProvider(), requestHooks: hooks)
        using let connection = engine.OpenConnection(authenticated: true)
        using let session = engine.OpenSession(CancellationToken.None, owner: connection, publicId: "bound")
        let attachment = connection.FindOwningAttachment(session)!!
        await using let peer = CallbackPeer(connection)
        let args = JsonElement.Parse("{}")
        let queued = process.SessionHost.SendPromptAsync(attachment, HostRequestKind.UserInput,
            args, CancellationToken.None)
        Assert.Equal(method, (await peer.ReadAsync(watchdog)).GetProperty("method").GetString())

        try {
            Assert.True(connection.RequestOutput.Complete())
            let refused = process.SessionHost.SendPromptAsync(attachment, HostRequestKind.UserInput,
                args, CancellationToken.None)
            Assert.True(refused.IsCompleted)
            let error = await Assert.ThrowsAsync[StructuredRequestException](() -> refused)
            Assert.Equal(RequestErrorCode.ConnectionInactive, error.Error.Code)
            await cleanupStarted.Task.WaitAsync(watchdog)
            Assert.Equal(1, connection.PendingCallbacks)
            Assert.False(queued.IsCompleted)
        } finally {
            let _ = releaseCleanup.TrySetResult()
        }
        let closed = await Assert.ThrowsAsync[StructuredRequestException](() -> queued.WaitAsync(watchdog))
        Assert.Equal(RequestErrorCode.ConnectionInactive, closed.Error.Code)
    }

    @Fact
    public async func ShellPromptAndDismissalUseThePinnedAttachmentEvenAfterAProviderChange() Task {
        let capability = "shell-authentication"
        let effect = "shell_authentication_request"
        let cancelEffect = "shell_authentication_cancel"
        let host = StandaloneSessionHost(SessionHostEffectRouting.Standalone.WithShellAuthentication())
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host,
            CallbackRegistration([]string{"shellAuthentication.request", "shellAuthentication.cancel"})))
        await using let engine = process.OpenEngine(LaunchConfiguration(), contract: []NativeContractRoute{
            EngineRoute("shellAuthentication.request"), EngineRoute("shellAuthentication.cancel")
        }, clock: ManualTimeProvider())
        using let first = engine.OpenConnection(authenticated: true)
        using let second = engine.OpenConnection(authenticated: true)
        using let session = engine.OpenSession(CancellationToken.None, owner: first, publicId: "bound")
        using let original = first.FindOwningAttachment(session)!!
        using let alternate = second.AttachSession(session)
        await using let provider = CallbackPeer(first)
        await using let other = CallbackPeer(second)
        let args = JsonElement.Parse("{\"requestId\":\"one\",\"sessionId\":\"spoofed\",\"prompt\":\"continue?\"}")
        await AssertFallThrough(() -> session.InvokeHostEffectAsync(effect, args, CancellationToken.None))
        host.DeclareCapability(original, capability)
        let pending = session.InvokeHostEffectAsync(effect, args, CancellationToken.None, "test-extension")
        let callback = await provider.ReadAsync(watchdog)
        Assert.Equal("shellAuthentication.request", callback.GetProperty("method").GetString())
        Assert.Equal("bound", callback.GetProperty("params").GetProperty("sessionId").GetString())
        Assert.Equal("continue?", callback.GetProperty("params").GetProperty("prompt").GetString())
        Assert.False(callback.GetProperty("params").TryGetProperty("callerExtensionId", out _))
        Assert.False(pending.IsCompleted)
        await AssertNoPriorFrame(second, other)

        host.DeclareCapability(alternate, capability)
        await provider.ReplyAsync(callback, watchdog)
        let result = Assert.IsType[CallbackResult](await pending.WaitAsync(watchdog))
        Assert.True(result.Value.GetBoolean())

        let dismissal = session.InvokeHostEffectAsync(cancelEffect, JsonElement.Parse("{\"requestId\":\"one\"}"),
            CancellationToken.None)
        let dismissalFrame = await provider.ReadAsync(watchdog)
        Assert.Equal("shellAuthentication.cancel", dismissalFrame.GetProperty("method").GetString())
        Assert.Equal("one", dismissalFrame.GetProperty("params").GetProperty("requestId").GetString())
        await AssertNoPriorFrame(second, other)
        await provider.ReplyAsync(dismissalFrame, watchdog)
        let _ = Assert.IsType[CallbackResult](await dismissal.WaitAsync(watchdog))

        let next = JsonElement.Parse("{\"requestId\":\"two\"}")
        let secondPrompt = session.InvokeHostEffectAsync(effect, next, CancellationToken.None)
        await other.ReplyAsync(await other.ReadAsync(watchdog), watchdog)
        let _ = await secondPrompt.WaitAsync(watchdog)
        alternate.Dispose()
        using let replacement = second.AttachSession(session)
        host.DeclareCapability(replacement, capability)
        let closed = await Assert.ThrowsAsync[StructuredRequestException](() ->
            session.InvokeHostEffectAsync(cancelEffect, next, CancellationToken.None))
        Assert.Equal(RequestErrorCode.ConnectionInactive, closed.Error.Code)
        await AssertNoPriorFrame(first, provider)
        await AssertNoPriorFrame(second, other)
    }

    @Fact
    public async func ClosingNewerProviderCannotDeclareOrDisplaceTheLiveProvider() Task {
        let method = "shellAuthentication.request"
        let capability = "shell-authentication"
        let host = StandaloneSessionHost(SessionHostEffectRouting.Standalone.WithShellAuthentication())
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host, CallbackRegistration([]string{method})))
        await using let engine = process.OpenEngine(LaunchConfiguration(), contract: []NativeContractRoute{EngineRoute(method)},
            clock: ManualTimeProvider())
        using let older = engine.OpenConnection(authenticated: true)
        using let newer = engine.OpenConnection(authenticated: true)
        using let session = engine.OpenSession(CancellationToken.None, owner: older, publicId: "bound")
        using let original = older.FindOwningAttachment(session)!!
        using let latest = newer.AttachSession(session)
        await using let livePeer = CallbackPeer(older)
        let closing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let allowCleanup = ManualResetEventSlim(false)
        await using let closingPeer = CallbackPeer(newer, onInputEnd: () -> {
            closing.SetResult()
            Assert.True(allowCleanup.Wait(watchdog))
        })
        try {
            host.DeclareCapability(original, capability)
            host.DeclareCapability(latest, capability)
            newer.Dispose()
            await closing.Task.WaitAsync(watchdog)
            Assert.Equal(ConnectionPhase.Closing, newer.Phase)
            Assert.True(latest.IsAttached)
            let _ = Assert.Throws[InvalidOperationException](() -> host.DeclareCapability(latest, capability))

            let pending = session.InvokeHostEffectAsync("shell_authentication_request",
                JsonElement.Parse("{\"requestId\":\"fallback\"}"), CancellationToken.None)
            Assert.False(pending.IsCompleted)
            let frame = await livePeer.ReadAsync(watchdog)
            Assert.Equal(method, frame.GetProperty("method").GetString())
            await livePeer.ReplyAsync(frame, watchdog)
            let _ = Assert.IsType[CallbackResult](await pending.WaitAsync(watchdog))
        } finally {
            allowCleanup.Set()
        }
    }

    @Fact
    public async func ProviderFlushingAReliableEncodeFailureCannotDeclareOrDisplaceTheLiveProvider() Task {
        let method = "shellAuthentication.request"
        let capability = "shell-authentication"
        let effect = "shell_authentication_request"
        let host = StandaloneSessionHost(SessionHostEffectRouting.Standalone.WithShellAuthentication())
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host, CallbackRegistration([]string{method})))
        let engine = process.OpenEngine(LaunchConfiguration(), contract: []NativeContractRoute{EngineRoute(method)},
            clock: ManualTimeProvider())
        using let older = engine.OpenConnection(authenticated: true)
        using let newer = engine.OpenConnection(authenticated: true)
        using let session = engine.OpenSession(CancellationToken.None, owner: older, publicId: "bound")
        using let original = older.FindOwningAttachment(session)!!
        using let latest = newer.AttachSession(session)
        await using let livePeer = CallbackPeer(older)
        let rejected = HostEventTests.RejectFrameMemory()
        // The bad frame joins the first callback's batch, so the writer seals and then holds its flush.
        let sink = HostEventTests.GatedFailureFlushSink(() -> {
            Assert.True(newer.RequestOutput.TryEnqueue(rejected.Body))
        }, watchdog)
        let pipe = Pipe()
        let run = newer.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, sink, TimeProvider.System, () -> {}, CancellationToken.None)
        var verified = false
        try {
            host.DeclareCapability(original, capability)
            host.DeclareCapability(latest, capability)
            let flushing = session.InvokeHostEffectAsync(effect, JsonElement.Parse("{\"requestId\":\"flushing\"}"),
                CancellationToken.None)
            let _ = await sink.FlushStarted.Task.WaitAsync(watchdog)
            Assert.Equal(ConnectionPhase.Active, newer.Phase)
            Assert.True(latest.IsAttached)
            let _ = Assert.Throws[InvalidOperationException](() -> host.DeclareCapability(latest, capability))

            let pending = session.InvokeHostEffectAsync(effect, JsonElement.Parse("{\"requestId\":\"fallback\"}"),
                CancellationToken.None)
            let frame = await livePeer.ReadAsync(watchdog)
            Assert.Equal(method, frame.GetProperty("method").GetString())
            Assert.Equal("fallback", frame.GetProperty("params").GetProperty("requestId").GetString())
            await livePeer.ReplyAsync(frame, watchdog)
            let _ = Assert.IsType[CallbackResult](await pending.WaitAsync(watchdog))

            sink.ReleaseFlush.SetResult()
            let closed = await Assert.ThrowsAsync[StructuredRequestException](() -> flushing.WaitAsync(watchdog))
            Assert.Equal(RequestErrorCode.ConnectionInactive, closed.Error.Code)
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> run).WaitAsync(watchdog)
            verified = true
        } finally {
            let _ = sink.ReleaseFlush.TrySetResult()
            pipe.Writer.Complete()
            try { await engine.DisposeAsync().AsTask().WaitAsync(watchdog) }
            catch (TimeoutException) when (!verified) { }
        }
    }

    @Fact
    public async func ShellPromptCanRetryAfterNoEnqueueButKeepsItsPinAfterReplyCancellation() Task {
        let request = "shellAuthentication.request"
        let cancel = "shellAuthentication.cancel"
        let effect = "shell_authentication_request"
        let host = StandaloneSessionHost(SessionHostEffectRouting.Standalone.WithShellAuthentication())
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host, CallbackRegistration([]string{request, cancel})))
        await using let engine = process.OpenEngine(LaunchConfiguration(),
            contract: []NativeContractRoute{EngineRoute(request), EngineRoute(cancel)}, clock: ManualTimeProvider())
        using let connection = engine.OpenConnection(authenticated: true)
        using let session = engine.OpenSession(CancellationToken.None, owner: connection, publicId: "bound")
        using let attachment = connection.FindOwningAttachment(session)!!
        host.DeclareCapability(attachment, "shell-authentication")
        let args = JsonElement.Parse("{\"requestId\":\"retry\"}")

        let inactive = await Assert.ThrowsAsync[StructuredRequestException](() ->
            session.InvokeHostEffectAsync(effect, args, CancellationToken.None))
        Assert.Equal(RequestErrorCode.ConnectionInactive, inactive.Error.Code)

        await using let peer = CallbackPeer(connection)
        using let replyCancellation = CancellationTokenSource()
        let pending = session.InvokeHostEffectAsync(effect, args, replyCancellation.Token)
        Assert.Equal(request, (await peer.ReadAsync(watchdog)).GetProperty("method").GetString())
        replyCancellation.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> pending.WaitAsync(watchdog))
        Assert.Equal("$/cancelRequest", (await peer.ReadAsync(watchdog)).GetProperty("method").GetString())

        let dismissal = session.InvokeHostEffectAsync("shell_authentication_cancel", args, CancellationToken.None)
        let frame = await peer.ReadAsync(watchdog)
        Assert.Equal(cancel, frame.GetProperty("method").GetString())
        await peer.ReplyAsync(frame, watchdog)
        let _ = Assert.IsType[CallbackResult](await dismissal.WaitAsync(watchdog))
    }

    @Fact
    public async func StandaloneServerDrainsBothEventPathsWithOneWorkerLifetime() Task {
        let process = RuntimeHost.Process
        await using let engine = process.OpenEngine(LaunchConfiguration(), clock: ManualTimeProvider())
        using let origin = engine.HostEvents.EnterOrigin()
        using let connection = engine.OpenConnection()
        using let session = engine.OpenSession(CancellationToken.None, owner: connection)
        await using let client = CallbackPeer(connection)
        let started = await client.ReadAsync(watchdog)
        Assert.Equal("session.event", started.GetProperty("method").GetString())
        Assert.Equal("session.start", started.GetProperty("params").GetProperty("event").GetProperty("type").GetString())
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
    public func OnlyUserInputAndExitPlanAddDirectDeliveryToTheirEvent() {
        let broadcast = []string{"external_tool.requested", "permission.requested", "user_input.requested",
            "exit_plan_mode.requested", "elicitation.requested", "sampling.requested", "mcp.oauth_required",
            "mcp.headers_refresh_required", "command.execute"}
        let kinds = Enum.GetValues[HostRequestKind]()
        Assert.Equal(broadcast.Length, kinds.Length)
        let events = System.Collections.Generic.HashSet[string](broadcast, StringComparer.Ordinal)
        for kind in kinds {
            let route = HostRequestRouting.Get(kind)
            Assert.True(events.Remove(route.EventName))
            Assert.False(string.IsNullOrEmpty(route.Settlement))
            if kind == HostRequestKind.UserInput {
                Assert.Equal("user_input.requested", route.EventName)
                Assert.Equal("session.ui.handlePendingUserInput", route.Settlement)
                Assert.Equal("userInput.request", route.OptedInCallback)
                Assert.True(route.FirstAnswerWins)
            } else if kind == HostRequestKind.ExitPlanMode {
                Assert.Equal("exit_plan_mode.requested", route.EventName)
                Assert.Equal("session.ui.handlePendingExitPlanMode", route.Settlement)
                Assert.Equal("exitPlanMode.request", route.OptedInCallback)
                Assert.True(route.FirstAnswerWins)
            } else {
                Assert.Null(route.OptedInCallback)
            }
        }
        Assert.Empty(events)
    }

    private func CheckDomain(routes SessionHostEffectRouting, domain SessionHostEffectDomain, names string) {
        for name in names.Split(' ') {
            let route = Assert.IsType[FallThroughEffect](routes.Find(name))
            Assert.Equal(domain, route.Domain)
        }
    }

    private async func AssertFallThrough(invoke Func[Task[CallbackReply]]) Task[RequestErrorEnvelope] {
        let error = await Assert.ThrowsAsync[StructuredRequestException](() -> invoke())
        Assert.Equal(RequestErrorCode.MethodNotFound, error.Error.Code)
        Assert.Equal("Session host effect not implemented.", error.Error.Message)
        Assert.Null(error.Error.Data)
        return error.Error
    }

    private func EngineRoute(method string, methodScope string = "clientSession", stability string = "stable") NativeContractRoute ->
        NativeContractRoute(method, methodScope, method, true, nil,
            ContractAccess(false, false, false), stability, "fixture", "public", true)

    private async func AssertNoPriorFrame(connection ConnectionScope, peer CallbackPeer) Task {
        Assert.True(connection.RequestOutput.TryEnqueue(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"method\":\"fixture.barrier\"}")))
        Assert.Equal("fixture.barrier", (await peer.ReadAsync(watchdog)).GetProperty("method").GetString())
    }

    private class RegisteredEngine : IHostProtocolEngine {
        private let host SessionHost
        internal init(host SessionHost) { this.host = host }
        public prop FeatureId string -> "fixture"
        public func CreateSessionHost() SessionHost -> host
    }

    private class FixtureHost : SessionHost {
        internal init() {}
        internal override func InvokeAsync(session SessionScope, request SessionHostEffectRequest,
                                           token CancellationToken) Task[CallbackReply] ->
            Task.FromResult[CallbackReply](CallbackResult(JsonElement.Parse("\"${request.SessionId}\"")))
    }

    private class SessionDelivery : ISessionEventDelivery {
        private let signal TaskCompletionSource[SessionScope] =
            TaskCompletionSource[SessionScope](TaskCreationOptions.RunContinuationsAsynchronously)
        internal prop HandedOff Task[SessionScope] -> signal.Task
        public func Handoff(session SessionScope) -> signal.SetResult(session)
    }

    private class CallbackRegistration : INativeHandlerRegistrar {
        public prop FeatureId string -> "fixture"
        public func RegisterNativeHandlers(registry NativeHandlerRegistry) {
            for method in Methods { registry.RegisterEngineRequest("clientSession", method) }
        }

        private let Methods []string
        internal init(methods []string) { Methods = methods }
    }

    private class CallbackPeer : IAsyncDisposable {
        private let pipe Pipe = Pipe()
        private let frames Channel[ReadOnlyMemory[uint8]] = Channel.CreateUnbounded[ReadOnlyMemory[uint8]]()
        private let connection ConnectionScope
        private let running Task

        internal init(connection ConnectionScope, onInputEnd Action? = nil) {
            this.connection = connection
            let sink = InProcessFrameSink(frame -> { let _ = frames.Writer.TryWrite(frame) })
            running = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, sink, connection.Engine.Clock,
                () -> {}, CancellationToken.None, onInputEnd: onInputEnd)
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

internal shared class HostScopeFixture {
    internal func CreateRegistry(host IHostProtocolEngine? = nil, registrar INativeHandlerRegistrar? = nil,
                                 tools IToolHandlers? = nil, repositoryFiles IRepositorySettingsReader? = nil,
                                 toolPhase ITurnToolPhaseFactory? = nil, executionTarget IExecutionTarget? = nil) SeamRegistry {
        let registry = SeamRegistry()
        let sessions = FixtureHooks()
        registry.SessionConstruction.Register(sessions)
        registry.SessionControl.Register(sessions)
        registry.NativeSessionExecution.Register(sessions)
        registry.MethodInvocation.Register(sessions)
        registry.LifecycleProvider.Register(sessions)
        if executionTarget?.Kind != "local" { registry.ExecutionTargets.Register(RuntimeCore.CreateLocalExecutionTarget()) }
        if executionTarget != nil { registry.ExecutionTargets.Register(executionTarget) }
        if host != nil { registry.HostProtocolEngine.Register(host) }
        if registrar != nil { registry.NativeHandlerRegistrars.Register(registrar) }
        if tools != nil { registry.ToolHandlers.Register(tools) }
        if toolPhase != nil { registry.TurnToolPhase.Register(toolPhase) }
        if repositoryFiles != nil { registry.RepositorySettingsReader.Register(repositoryFiles) }
        registry.Build()
        return registry
    }

    private class FixtureHooks : ISessionConstruction, ISessionControl, INativeSessionExecution, IMethodInvocation, ILifecycleProvider {
        public prop FeatureId string -> "fixture"
    }
}
