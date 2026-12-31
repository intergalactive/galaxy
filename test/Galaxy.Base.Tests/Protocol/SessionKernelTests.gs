package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Network
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Base.Tools
import SessionStartEventBuilder = Galaxy.Contracts.SessionStartEventBuilder
import SessionEventsJsonContext = Galaxy.Contracts.SessionEventsJsonContext
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Providers
import Galaxy.Testing.Common
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.IO.Pipelines
import System.Linq
import System.Net
import System.Reflection
import System.Runtime.CompilerServices
import System.Text
import System.Text.Json
import System.Text.Json.Serialization.Metadata
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class SessionKernelTests {
    private let watchdog TimeSpan = TestLiveness.Watchdog
    private let providerOptions JsonElement = JsonElement.Parse(
        "{\"model\":\"gpt-4o\",\"provider\":{\"type\":\"openai\",\"baseUrl\":\"https://provider.invalid\",\"wireApi\":\"completions\",\"apiKey\":\"test-only\"}}")

    private func OpenTestEngine(host IHostProtocolEngine? = nil, clock TimeProvider? = nil,
                                dataDirectory string? = nil, requestHooks RequestPipelineHooks? = nil,
                                configSources IReadOnlyList[string]? = nil,
                                repositoryFiles IRepositorySettingsReader? = nil,
                                toolPhase ITurnToolPhaseFactory? = nil) EngineScope {
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host, repositoryFiles: repositoryFiles, toolPhase: toolPhase))
        // Fetch startup reads proxy and trust settings even in tests that never use the network.
        let knobs = EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]()), TimeProvider.System)
        return process.OpenEngine(LaunchConfiguration(dataDirectory: dataDirectory, configSources: configSources), clock: clock, knobs: knobs,
            requestHooks: requestHooks)
    }

    @Fact
    public async func WarmResumeSharesNarrowedPolicyAndReplaysOnlyAfterReply() Task {
        using let directory = TestTempDirectory("warm-resume")
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), dataDirectory: directory.Path)
        using let first = engine.OpenConnection(authenticated: true)
        using let second = engine.OpenConnection(authenticated: true)
        let a = Pipe()
        let b = Pipe()
        let firstFrames = Channel.CreateUnbounded[JsonElement]()
        let secondFrames = Channel.CreateUnbounded[JsonElement]()
        let servingFirst = first.RunFramedAsync(a.Reader, FramingKind.Ndjson, CaptureFrames(firstFrames),
            engine.Clock, () -> {}, CancellationToken.None)
        let servingSecond = second.RunFramedAsync(b.Reader, FramingKind.Ndjson, CaptureFrames(secondFrames),
            engine.Clock, () -> {}, CancellationToken.None)
        try {
            let cwd = JsonEncodedText.Encode(directory.Path).ToString()
            await WriteFlagFrameAsync(a.Writer, 1, "session.create",
                "{\"sessionId\":\"warm-resume\",\"availableTools\":[\"view\",\"glob\"],\"workingDirectory\":\"$cwd\"}")
            let _ = AssertCreateReply(await ReadFlagReplyAsync(firstFrames.Reader))
            AssertSessionEvent(await ReadFlagReplyAsync(firstFrames.Reader), "warm-resume", "session.start")
            let session = engine.FindSession("warm-resume")!!
            let route = session.Route!!
            let workspace = ResumeWorkspace()
            route.WorkingDirectory.Workspace.SetOrThrow(workspace)
            let _ = route.WorkingDirectory.Settle(route.WorkingDirectory.PersistVersion,
                SessionDirectoryContext(directory.Path, directory.Path, "example/resume", "github", "github.com", "main"))
            route.Mode.Current = SessionMode.Plan
            route.Permissions.TemporaryAllowAll = true

            await WriteFlagFrameAsync(b.Writer, 2, "session.resume",
                "{\"sessionId\":\"warm-resume\",\"availableTools\":[\"view\",\"custom:missing\"],\"continuePendingWork\":true}")
            let config = AssertCreateReply(await ReadFlagReplyAsync(secondFrames.Reader), 2).GetProperty("sessionConfiguration")
            Assert.Equal("[\"view\"]", config.GetProperty("availableTools").GetRawText())
            Assert.Equal("[\"custom:missing\"]", config.GetProperty("droppedAvailableTools").GetRawText())
            let replay = await ReadFlagReplyAsync(secondFrames.Reader)
            let live = await ReadFlagReplyAsync(firstFrames.Reader)
            AssertSessionEvent(replay, "warm-resume", "session.resume")
            let resumed = replay.GetProperty("params").GetProperty("event")
            Assert.Equal(live.GetProperty("params").GetProperty("event").GetProperty("id").GetString(), resumed.GetProperty("id").GetString())
            let context = resumed.GetProperty("data").GetProperty("context")
            Assert.Equal(directory.Path, context.GetProperty("cwd").GetString())
            Assert.Equal(directory.Path, context.GetProperty("gitRoot").GetString())
            Assert.Equal("example/resume", context.GetProperty("repository").GetString())
            Assert.Equal("github", context.GetProperty("hostType").GetString())
            Assert.Equal("main", context.GetProperty("branch").GetString())
            Assert.Same(session, engine.FindSession("warm-resume"))
            Assert.True(route.WorkingDirectory.Workspace.TryGet(out let resumedWorkspace))
            Assert.Same(workspace, resumedWorkspace)
            Assert.Equal(SessionMode.Plan, route.Mode.Current)
            Assert.Equal(InitialPermissionMode.Manual, route.Permissions.Effective)
            let before = route.Events.DurableEventCount()

            await WriteFlagFrameAsync(a.Writer, 3, "session.resume", "{\"sessionId\":\"warm-resume\",\"disableResume\":true}")
            let firstConfig = AssertCreateReply(await ReadFlagReplyAsync(firstFrames.Reader), 3).GetProperty("sessionConfiguration")
            Assert.Equal("[\"view\"]", firstConfig.GetProperty("availableTools").GetRawText())
            Assert.False(firstConfig.TryGetProperty("droppedAvailableTools", out _))
            Assert.Equal(before, route.Events.DurableEventCount())
            await WriteFlagFrameAsync(a.Writer, 4, "ping", "{}")
            await WriteFlagFrameAsync(b.Writer, 5, "ping", "{}")
            Assert.Equal(4, (await ReadFlagReplyAsync(firstFrames.Reader)).GetProperty("id").GetInt32())
            Assert.Equal(5, (await ReadFlagReplyAsync(secondFrames.Reader)).GetProperty("id").GetInt32())
            await WriteFlagFrameAsync(b.Writer, 6, "session.resume", "{\"sessionId\":\"warm-res\"}")
            let missing = await ReadFlagReplyAsync(secondFrames.Reader)
            Assert.Equal(6, missing.GetProperty("id").GetInt32())
            Assert.Contains("Session not found for sessionId: warm-res", missing.GetProperty("error").GetProperty("message").GetString())

            await WriteFlagFrameAsync(b.Writer, 7, "session.resume", "{\"sessionId\":\"warm-resume\"}")
            let _ = AssertCreateReply(await ReadFlagReplyAsync(secondFrames.Reader), 7)
            let next = await ReadFlagReplyAsync(secondFrames.Reader)
            AssertSessionEvent(next, "warm-resume", "session.resume")
            Assert.NotEqual(resumed.GetProperty("id").GetString(),
                next.GetProperty("params").GetProperty("event").GetProperty("id").GetString())
            await WriteFlagFrameAsync(b.Writer, 8, "ping", "{}")
            Assert.Equal(8, (await ReadFlagReplyAsync(secondFrames.Reader)).GetProperty("id").GetInt32())
        } finally {
            a.Writer.Complete()
            b.Writer.Complete()
            await Task.WhenAll(servingFirst, servingSecond).WaitAsync(watchdog)
        }
    }

    @Fact
    public async func WarmResumeRejectsReplacementUnderTheDispatchWriter() Task {
        using let directory = TestTempDirectory("resume-replacement")
        let host = ResumeReplacementHost()
        await using let engine = OpenTestEngine(host, dataDirectory: directory.Path)
        using let connection = engine.OpenConnection(authenticated: true)
        let token = CancellationToken.None
        await using let original = engine.OpenSession(token, publicId: "original")
        await using let replacement = engine.OpenSession(token, publicId: "replacement")
        host.Replacement = replacement
        original.Route!!.Permissions.TemporaryAllowAll = true
        let eventCount = original.Route!!.Events.DurableEventCount()
        let error = await Assert.ThrowsAsync[InvalidOperationException](() ->
            SessionResume.ResumeAsync(connection, JsonElement.Parse("{\"sessionId\":\"original\",\"availableTools\":[]}"), token)
                .WaitAsync(watchdog))
        Assert.Equal("active session handle changed", error.Message)
        Assert.True(original.Route!!.Permissions.TemporaryAllowAll)
        Assert.Equal(eventCount, original.Route!!.Events.DurableEventCount())
        Assert.False(connection.HasOwningAttachment(original))
    }

    private class ResumeReplacementHost : SessionHost, IHostProtocolEngine {
        public prop FeatureId string -> "resume-replacement-test"
        public func CreateSessionHost() SessionHost -> this
        internal var Replacement SessionScope?

        internal override func ResumeLiveSession(connection ConnectionScope, session SessionScope, options JsonElement,
                                                 token CancellationToken) SessionScope {
            Assert.True(session.Route!!.Locks.Dispatch.IsWriteLockHeldByCurrentFlow)
            return Replacement!!
        }
    }

    private class ResumeWorkspace : IResolvedSessionWorkspace {
        public func TargetForPath(path string) ExecutionTargetDescriptor -> ExecutionTargetDescriptor.Local
    }

    @Fact
    public async func ConcurrentWarmResumesPublishRepliesBeforeOpeningTheirDeliveryGate() Task {
        let firstGate = CreateSignal()
        let release = CreateSignal()
        let secondAdmitted = CreateSignal()
        let hooks = RequestPipelineHooks{
            TokenGate: (_, request) -> {
                if request.Message.Id.GetInt32() == 3 { secondAdmitted.TrySetResult() }
                return nil
            },
            BeforeResumeReply: (request, token) -> {
                if request.Message.Id.GetInt32() != 2 { return Task.CompletedTask }
                firstGate.TrySetResult()
                return release.Task.WaitAsync(token)
            }
        }
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), requestHooks: hooks)
        using let owner = engine.OpenConnection(authenticated: true)
        using let joiner = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(owner, "{\"sessionId\":\"overlap\",\"availableTools\":[\"view\",\"glob\"]}")
        let _ = owner.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(Channel.CreateUnbounded[JsonElement]()), UnexpectedWriterFailure)
        let session = engine.FindSession("overlap")!!
        await session.Route!!.Events.DrainAsync().WaitAsync(watchdog)
        await session.EventDelivery.DrainForResumeAsync(CancellationToken.None).WaitAsync(watchdog)
        let frames = Channel.CreateUnbounded[JsonElement]()
        let output = joiner.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(frames, lifecycle: true), UnexpectedWriterFailure)
        let first = StartResume(engine, joiner, output, 2, "{\"sessionId\":\"overlap\",\"availableTools\":[\"view\"]}")
        try {
            await firstGate.Task.WaitAsync(watchdog)
            Assert.False(joiner.HasOwningAttachment(session))
            Assert.Equal("[\"view\",\"glob\"]", SessionCreatePlan.Describe(session.Route!!).GetProperty("sessionConfiguration")
                .GetProperty("availableTools").GetRawText())
            let second = StartResume(engine, joiner, output, 3, "{\"sessionId\":\"overlap\"}")
            await secondAdmitted.Task.WaitAsync(watchdog)
            let route = session.Route!!
            let marker = await route.Events.EmitAsync("overlap", FixtureEmission("fixture.between-resumes"), CancellationToken.None)
            await route.Events.DrainAsync().WaitAsync(watchdog)
            await session.EventDelivery.DrainForResumeAsync(CancellationToken.None).WaitAsync(watchdog)
            Assert.False(frames.Reader.TryRead(out _))
            release.SetResult()
            let _ = AssertCreateReply(await ReadFlagReplyAsync(frames.Reader), 2)
            let intervening = await ReadFlagReplyAsync(frames.Reader)
            AssertSessionEvent(intervening, "overlap", "fixture.between-resumes")
            Assert.Equal(marker.Id, intervening.GetProperty("params").GetProperty("event").GetProperty("id").GetString())
            let _ = AssertLifecycle(await ReadFlagReplyAsync(frames.Reader), "overlap", "session.updated")
            AssertSessionEvent(await ReadFlagReplyAsync(frames.Reader), "overlap", "session.resume")
            let afterFirst = await ReadFlagReplyAsync(frames.Reader)
            if afterFirst.TryGetProperty("method", out _) {
                let _ = AssertLifecycle(afterFirst, "overlap", "session.updated")
                let _ = AssertCreateReply(await ReadFlagReplyAsync(frames.Reader), 3)
            } else {
                let _ = AssertCreateReply(afterFirst, 3)
                let _ = AssertLifecycle(await ReadFlagReplyAsync(frames.Reader), "overlap", "session.updated")
            }
            AssertSessionEvent(await ReadFlagReplyAsync(frames.Reader), "overlap", "session.resume")
            let _ = AssertLifecycle(await ReadFlagReplyAsync(frames.Reader), "overlap", "session.updated")
            await Task.WhenAll(first, second).WaitAsync(watchdog)
            Assert.False(frames.Reader.TryRead(out _))
        } finally {
            release.TrySetResult()
            await first.WaitAsync(watchdog)
        }
    }

    @Fact
    public async func RejectedWarmJoinDoesNotCommitItsPolicyOrAttachment() Task {
        let suspended = CreateSignal()
        let reject = CreateSignal()
        let hooks = RequestPipelineHooks{BeforeResumeReply: (_, token) -> {
            suspended.TrySetResult()
            return reject.Task.WaitAsync(token)
        }}
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), requestHooks: hooks)
        using let owner = engine.OpenConnection(authenticated: true)
        using let joiner = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(owner, "{\"sessionId\":\"failed-join\",\"availableTools\":[\"view\",\"glob\"]}")
        let peerFrames = Channel.CreateUnbounded[JsonElement]()
        let peerOutput = owner.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(peerFrames), UnexpectedWriterFailure)
        let session = engine.FindSession("failed-join")!!
        let route = session.Route!!
        await route.Events.DrainAsync().WaitAsync(watchdog)
        await session.EventDelivery.DrainForResumeAsync(CancellationToken.None).WaitAsync(watchdog)
        let count = route.Events.DurableEventCount()
        let frames = Channel.CreateUnbounded[JsonElement]()
        let output = joiner.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(frames), UnexpectedWriterFailure)
        let rejected = StartResume(engine, joiner, output, 2, "{\"sessionId\":\"failed-join\",\"availableTools\":[]}")
        try {
            await suspended.Task.WaitAsync(watchdog)
            let original = owner.FindOwningAttachment(session)!!
            lock engine.SessionGate {
                Assert.True(session.Attachments.IsLastOwner(original, out let provisional))
                Assert.False(provisional)
            }
        } finally {
            reject.TrySetException(InvalidOperationException("reject staged resume"))
        }
        let response = await ReadFlagReplyAsync(frames.Reader)
        Assert.True(response.TryGetProperty("error", out _))
        await rejected.WaitAsync(watchdog)
        Assert.False(joiner.HasOwningAttachment(session))
        Assert.Contains("glob", session.Route!!.Tools.Policy.Available)
        Assert.False(frames.Reader.TryRead(out _))
        await route.Events.DrainAsync().WaitAsync(watchdog)
        await session.EventDelivery.DrainForResumeAsync(CancellationToken.None).WaitAsync(watchdog)
        Assert.Equal(count, route.Events.DurableEventCount())
        Assert.DoesNotContain(route.Events.Read(nil, 100), record -> record.Type == "session.resume")
        await engine.Requests.Start(owner, Assert.IsType[Request](JsonRpcClassifier.Classify(
             ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"ping\",\"params\":{}}")))),
             peerOutput).Completion.WaitAsync(watchdog)
        var peer = await ReadFlagReplyAsync(peerFrames.Reader)
        while peer.TryGetProperty("method", out _) {
            Assert.NotEqual("session.resume", peer.GetProperty("params").GetProperty("event").GetProperty("type").GetString())
            peer = await ReadFlagReplyAsync(peerFrames.Reader)
        }
        Assert.Equal(4, peer.GetProperty("id").GetInt32())
    }

    @Fact
    public async func ResumeOverflowRejectsOnlyTheJoinerAndUnblocksSameConnectionRefresh() Task {
        let suspended = CreateSignal()
        let release = CreateSignal()
        let hooks = RequestPipelineHooks{BeforeResumeReply: (_, token) -> {
            suspended.TrySetResult()
            return release.Task.WaitAsync(token)
        }}
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), requestHooks: hooks)
        using let owner = engine.OpenConnection(authenticated: true)
        using let joiner = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(owner, "{\"sessionId\":\"overflow\",\"availableTools\":[]}")
        let _ = owner.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(Channel.CreateUnbounded[JsonElement]()), UnexpectedWriterFailure)
        let session = engine.FindSession("overflow")!!
        await session.Route!!.Events.DrainAsync().WaitAsync(watchdog)
        await session.EventDelivery.DrainForResumeAsync(CancellationToken.None).WaitAsync(watchdog)
        let frames = Channel.CreateUnbounded[JsonElement]()
        let output = joiner.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(frames, lifecycle: true), UnexpectedWriterFailure)
        let token = CancellationToken.None
        let original = (await engine.AttachLiveSessionAsync("overflow", joiner, token)).Handle!!
        let pending = StartResume(engine, joiner, output, 2, "{\"sessionId\":\"overflow\"}")
        try {
            await suspended.Task.WaitAsync(watchdog)
            let refresh = engine.AttachLiveSessionAsync("overflow", joiner, token)
            Assert.False(refresh.IsCompleted)
            lock engine.SessionGate {
                let frame = SessionLifecycleNotification.Encode(session.Route!!, "session.updated",
                    SessionLifecycleNotification.FormatTime(engine.Clock.GetUtcNow()))
                for i in 0 ... (EventCoreLimits.PendingDeliveryEntries + 1) { joiner.HandoffLifecycleLocked(session, frame) }
            }
            release.SetResult()
            let response = await ReadFlagReplyAsync(frames.Reader)
            Assert.Contains("reattach and resync", response.GetProperty("error").GetProperty("message").GetString())
            let result = await refresh.WaitAsync(watchdog)
            using let refreshed = result.Handle!!
            Assert.NotSame(original, refreshed)
            Assert.False(original.IsAttached)
            Assert.Equal("opened", result.Status)
            Assert.Same(session, engine.FindSession("overflow"))
            Assert.True(owner.HasOwningAttachment(session))
            Assert.DoesNotContain(session.Route!!.Events.Read(nil, 100), record -> record.Type == "session.resume")
        } finally {
            release.TrySetResult()
            await pending.WaitAsync(watchdog)
        }
    }

    @Fact
    public async func WarmResumeAppliesExplicitRunOptionsAndKeepsPeerTools() Task {
        using let directory = TestTempDirectory("resume-options")
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), dataDirectory: directory.Path)
        using let owner = engine.OpenConnection(authenticated: true)
        using let joiner = engine.OpenConnection(authenticated: true)
        let cwd = JsonEncodedText.Encode(directory.Path).ToString()
        let _ = await CreateAsync(owner, "{\"sessionId\":\"warm-options\",\"workingDirectory\":\"$cwd\"," +
            "\"availableTools\":[\"custom:owned\",\"custom:peer\"],\"tools\":[{\"name\":\"owned\",\"description\":\"owner's tool\"}]}")
        let session = engine.FindSession("warm-options")!!
        let old = session.TurnLoop
        let token = CancellationToken.None
        let _ = await SessionResume.ResumeAsync(joiner, JsonElement.Parse("{\"sessionId\":\"warm-options\",\"disableResume\":true," +
            "\"streaming\":true,\"errorCodesToRetry\":[418],\"tools\":[{\"name\":\"peer\",\"description\":\"peer tool\"}]}"), token)
        Assert.False(old.Streaming)
        Assert.True(session.TurnLoop.Streaming)
        Assert.True(session.TurnLoop.AllowsExtraStatus(418))
        let delta = EventEmission("assistant.message_delta", JsonElement.Parse("{}"), Ephemeral: true)
        Assert.NotNull(await session.Route!!.Events.TryEmitAsync("warm-options", delta, token))
        let both = session.Route!!.Tools.Configuration.Surface!!
        Assert.Contains(both.Tools, tool -> tool.Name == "owned")
        Assert.Contains(both.Tools, tool -> tool.Name == "peer")
        let _ = await SessionResume.ResumeAsync(joiner, JsonElement.Parse(
            "{\"sessionId\":\"warm-options\",\"disableResume\":true,\"streaming\":false,\"errorCodesToRetry\":[],\"tools\":[]}"), token)
        Assert.False(session.TurnLoop.Streaming)
        Assert.False(session.TurnLoop.AllowsExtraStatus(418))
        Assert.Null(await session.Route!!.Events.TryEmitAsync("warm-options", delta, token))
        let remaining = session.Route!!.Tools.Configuration.Surface!!
        Assert.Contains(remaining.Tools, tool -> tool.Name == "owned")
        Assert.DoesNotContain(remaining.Tools, tool -> tool.Name == "peer")
        let _ = await SessionResume.ResumeAsync(joiner, JsonElement.Parse("{\"sessionId\":\"warm-options\"," +
            "\"disableResume\":true,\"workingDirectory\":\"$cwd\"}"), token)
        let other = JsonEncodedText.Encode(Path.Combine(directory.Path, "different")).ToString()
        let changedDirectory = await Assert.ThrowsAsync[StructuredRequestException](() -> SessionResume.ResumeAsync(joiner, JsonElement.Parse(
            "{\"sessionId\":\"warm-options\",\"workingDirectory\":\"$other\"}"), token))
        Assert.Contains("Cannot change workingDirectory", changedDirectory.Message)
        let credentials = await Assert.ThrowsAsync[StructuredRequestException](() -> SessionResume.ResumeAsync(joiner, JsonElement.Parse(
            "{\"sessionId\":\"warm-options\",\"model\":\"gpt-4o\",\"provider\":{\"type\":\"openai\"," +
            "\"baseUrl\":\"https://provider.invalid\",\"wireApi\":\"completions\",\"apiKey\":\"test-only\"}}"), token))
        Assert.Contains("Cannot override provider bindings", credentials.Message)
        Assert.Equal(directory.Path, session.Route!!.WorkingDirectory.Cwd)
        let _ = await SessionResume.ResumeAsync(joiner, JsonElement.Parse(
            "{\"sessionId\":\"warm-options\",\"disableResume\":true,\"tools\":[{\"name\":\"peer\",\"description\":\"peer tool\"}]}"), token)
        joiner.DetachSession(session)
        let adopted = await CreateAsync(owner,
            "{\"sessionId\":\"warm-options\",\"availableTools\":[\"custom:owned\",\"custom:peer\"]}")
        let active = adopted.GetProperty("sessionConfiguration").GetProperty("activeTools").GetRawText()
        Assert.Equal("[\"owned\"]", active)
    }

    private func StartResume(engine EngineScope, connection ConnectionScope, output OutboundFrameWriter,
                             id int32, parameters string) Task ->
        engine.Requests.Start(connection, Assert.IsType[Request](JsonRpcClassifier.Classify(
            ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(
                "{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"session.resume\",\"params\":$parameters}")))), output).Completion

    @Fact
    public async func InvalidShellOptionsDoNotPublishCreateOrMutateWarmResume() Task {
        using let directory = TestTempDirectory("shell-options")
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), dataDirectory: directory.Path)
        using let owner = engine.OpenConnection(authenticated: true)
        using let peer = engine.OpenConnection(authenticated: true)
        owner.RecordClient(nil, false, true)
        peer.RecordClient(nil, false, true)
        let ownerFrames = Channel.CreateUnbounded[JsonElement]()
        let ownerWriter = owner.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(ownerFrames), UnexpectedWriterFailure)
        let invalid = "\"shellProcessFlags\":[\"-Command\"],\"shellToolProcessFlags\":[]"
        let create = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session.create\",\"params\":" +
            "{\"sessionId\":\"shell-atomic\",\"availableTools\":[\"glob\"],$invalid}}"
        await engine.Requests.Start(owner, Assert.IsType[Request](JsonRpcClassifier.Classify(
            ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(create)))), ownerWriter).Completion.WaitAsync(watchdog)
        let createError = (await ReadFlagReplyAsync(ownerFrames.Reader)).GetProperty("error")
        Assert.Equal(-32602, createError.GetProperty("code").GetInt32())
        Assert.Contains("shellProcessFlags", createError.GetProperty("message").GetString())
        Assert.Null(engine.FindSession("shell-atomic"))

        let _ = await CreateAsync(owner, "{\"sessionId\":\"shell-atomic\",\"availableTools\":[\"glob\"]}")
        let session = engine.FindSession("shell-atomic")!!
        let route = session.Route!!
        await route.Events.DrainAsync().WaitAsync(watchdog)
        let before = route.Events.DurableEventCount()
        let peerFrames = Channel.CreateUnbounded[JsonElement]()
        let peerWriter = peer.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(peerFrames), UnexpectedWriterFailure)
        let pending = StartResume(engine, peer, peerWriter, 2,
            "{\"sessionId\":\"shell-atomic\",\"availableTools\":[],\"streaming\":true,$invalid}")
        let resumeError = (await ReadFlagReplyAsync(peerFrames.Reader)).GetProperty("error")
        await pending.WaitAsync(watchdog)
        Assert.Equal(-32602, resumeError.GetProperty("code").GetInt32())
        Assert.Contains("shellProcessFlags", resumeError.GetProperty("message").GetString())
        Assert.False(peer.HasOwningAttachment(session))
        Assert.False(session.TurnLoop.Streaming)
        Assert.Contains("glob", route.Tools.Policy.Available)
        Assert.Equal(before, route.Events.DurableEventCount())
    }

    @Theory
    @InlineData("outputDir")
    @InlineData("pathSeparator")
    public async func MalformedLargeOutputDoesNotPublishCreateOrAcknowledgeWarmResume(field string) Task {
        using let directory = TestTempDirectory("large-output-atomic")
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), dataDirectory: directory.Path)
        using let owner = engine.OpenConnection(authenticated: true)
        using let peer = engine.OpenConnection(authenticated: true)
        owner.RecordClient(nil, false, true)
        peer.RecordClient(nil, false, true)
        let ownerFrames = Channel.CreateUnbounded[JsonElement]()
        let ownerWriter = owner.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(ownerFrames), UnexpectedWriterFailure)
        let invalid = "\"largeOutput\":{\"$field\":\"\\uD800\"}"
        let create = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session.create\",\"params\":" +
            "{\"sessionId\":\"spill-atomic\",\"availableTools\":[\"glob\"],$invalid}}"
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(create))))
        await engine.Requests.Start(owner, request, ownerWriter).Completion.WaitAsync(watchdog)
        let reply = await ReadFlagReplyAsync(ownerFrames.Reader)
        Assert.True(reply.TryGetProperty("error", out let createError), "Expected an error reply, got: ${reply.GetRawText()}")
        Assert.Equal(1, reply.GetProperty("id").GetInt32())
        Assert.Equal(-32602, createError.GetProperty("code").GetInt32())
        Assert.Contains(field, createError.GetProperty("message").GetString())
        Assert.Null(engine.FindSession("spill-atomic"))

        let _ = await CreateAsync(owner,
            "{\"sessionId\":\"spill-atomic\",\"availableTools\":[\"glob\"],\"largeOutput\":{\"maxSizeBytes\":4096}}")
        let session = engine.FindSession("spill-atomic")!!
        let route = session.Route!!
        await route.Events.DrainAsync().WaitAsync(watchdog)
        let before = route.Events.DurableEventCount()
        let peerFrames = Channel.CreateUnbounded[JsonElement]()
        let peerWriter = peer.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(peerFrames), UnexpectedWriterFailure)
        let pending = StartResume(engine, peer, peerWriter, 2,
            "{\"sessionId\":\"spill-atomic\",\"availableTools\":[],\"streaming\":true,$invalid}")
        let resumeReply = await ReadFlagReplyAsync(peerFrames.Reader)
        Assert.True(resumeReply.TryGetProperty("error", out let resumeError),
            "Expected an error reply, got: ${resumeReply.GetRawText()}")
        Assert.Equal(2, resumeReply.GetProperty("id").GetInt32())
        await pending.WaitAsync(watchdog)
        Assert.Equal(-32602, resumeError.GetProperty("code").GetInt32())
        Assert.Contains(field, resumeError.GetProperty("message").GetString())
        Assert.False(peer.HasOwningAttachment(session))
        Assert.False(session.TurnLoop.Streaming)
        Assert.Contains("glob", route.Tools.Policy.Available)
        Assert.Equal(LargeOutputConfig(MaxSizeBytes: 4096L), route.LargeOutput.Session)
        Assert.Equal(before, route.Events.DurableEventCount())
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable.")
    public async func ShellOptionsApplyToNewRecordsAndChildDoesNotOwnTheManager() Task {
        using let directory = TestTempDirectory("shell-lifecycle")
        using let deadline = CancellationTokenSource(watchdog)
        let token = deadline.Token
        let process = ProcessScope(HostScopeFixture.CreateRegistry(RuntimeCore.CreateStandaloneHostProtocolEngine()))
        await using let engine = process.OpenEngine(LaunchConfiguration(), executionLaunchers: ExecutionTests.LocalLaunchers())
        using let connection = engine.OpenConnection(authenticated: true)
        connection.RecordClient(nil, false, true)
        let cwd = JsonEncodedText.Encode(directory.Path).ToString()
        let _ = await CreateAsync(connection, "{\"sessionId\":\"shell-owner\",\"availableTools\":[]," +
            "\"workingDirectory\":\"$cwd\",\"shellToolProcessFlags\":[\"-f\"]}")
        let parent = engine.FindSession("shell-owner")!!
        let manager = parent.Route!!.Services.Shells
        let _ = await SessionCreate.CreateAsync(connection, JsonElement.Parse(
            "{\"sessionId\":\"shell-child\",\"shellToolProcessFlags\":[]}"), token, creator: parent)
        let child = engine.FindSession("shell-child")!!
        Assert.Same(manager, child.Route!!.Services.Shells)

        let variables = ImmutableArray[KeyValuePair[string, string]].Empty
        let command = "echo \"$$GALAXY_AGENT_SESSION_ID\"; case $$- in *f*) exit 7;; *) exit 0;; esac"
        let first = await child.Route!!.Services.Shells.StartAsync(command, directory.Path, variables, token,
            toolCallId: "child-shell-call", agentId: "shell-child")
        await first.Done.Task.WaitAsync(token)
        Assert.Equal(7, first.State.ExitCode)
        Assert.Equal("shell-owner\n", first.Output.Output)
        let childOutput = Assert.Single(parent.Route!!.Events.TailEphemeral(), record -> record.Type == "tool.shell_output")
        Assert.Equal("shell-child", childOutput.AgentId)
        await child.DisposeAsync()
        let _ = await SessionResume.ResumeAsync(connection, JsonElement.Parse(
            "{\"sessionId\":\"shell-owner\",\"disableResume\":true,\"shellToolProcessFlags\":[]}"), token)
        let existing = await manager.StartAsync(command, directory.Path, variables, token, id: first.ShellId)
        let newShell = await manager.StartAsync(command, directory.Path, variables, token)
        await Task.WhenAll(existing.Done.Task, newShell.Done.Task).WaitAsync(token)
        Assert.Equal(7, existing.State.ExitCode)
        Assert.Equal(0, newShell.State.ExitCode)
        await parent.DisposeAsync()
        let _ = await Assert.ThrowsAsync[ObjectDisposedException](() -> manager.StartAsync(command, directory.Path, variables, token))
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable.")
    public async func ShellOutputIsPublishedAsEphemeralSessionEvents() Task {
        using let directory = TestTempDirectory("shell-events")
        using let deadline = CancellationTokenSource(watchdog)
        let token = deadline.Token
        let process = ProcessScope(HostScopeFixture.CreateRegistry(RuntimeCore.CreateStandaloneHostProtocolEngine()))
        await using let engine = process.OpenEngine(LaunchConfiguration(), executionLaunchers: ExecutionTests.LocalLaunchers())
        using let connection = engine.OpenConnection(authenticated: true)
        connection.RecordClient(nil, false, true)
        let cwd = JsonEncodedText.Encode(directory.Path).ToString()
        let _ = await CreateAsync(connection, "{\"sessionId\":\"shell-events\",\"availableTools\":[],\"workingDirectory\":\"$cwd\"}")
        let route = engine.FindSession("shell-events")!!.Route!!
        let durable = route.Events.DurableEventCount()
        let execution = await route.Services.Shells.StartAsync("echo out; echo err >&2", directory.Path,
            ImmutableArray[KeyValuePair[string, string]].Empty, token, toolCallId: "call-shell")
        await execution.Done.Task.WaitAsync(token)
        let records = route.Events.TailEphemeral().Where(record -> record.Type == "tool.shell_output").ToArray()
        Assert.Equal(2, records.Length)
        for i in 0 ... records.Length {
            Assert.True(records[i].Ephemeral)
            let data = records[i].Snapshot().Data
            Assert.Equal("call-shell", data.GetProperty("toolCallId").GetString())
            Assert.Equal(int64(i), data.GetProperty("sequence").GetInt64())
        }
        Assert.Equal(durable, route.Events.DurableEventCount())
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable.")
    public async func InteractiveShellLogProvisionsFreshLocalSessionState() Task {
        using let directory = TestTempDirectory("shell-fresh-log")
        using let deadline = CancellationTokenSource(watchdog)
        let token = deadline.Token
        let process = ProcessScope(HostScopeFixture.CreateRegistry(RuntimeCore.CreateStandaloneHostProtocolEngine()))
        await using let engine = process.OpenEngine(LaunchConfiguration(dataDirectory: directory.Path),
            executionLaunchers: ExecutionTests.LocalLaunchers())
        using let connection = engine.OpenConnection(authenticated: true)
        connection.RecordClient(nil, false, true)
        let cwd = JsonEncodedText.Encode(directory.Path).ToString()
        let _ = await CreateAsync(connection, "{\"sessionId\":\"shell-fresh-log\",\"availableTools\":[]," +
            "\"workingDirectory\":\"$cwd\",\"logInteractiveShells\":true}")
        let session = engine.FindSession("shell-fresh-log")!!
        let state = session.LocalContext!!.StatePath
        Assert.False(Directory.Exists(state))
        let execution = await session.Route!!.Services.Shells.StartAsync("echo first", directory.Path,
            ImmutableArray[KeyValuePair[string, string]].Empty, token)
        await execution.Done.Task.WaitAsync(token)
        let log = Assert.Single(Directory.GetFiles(Path.Combine(state, "shell-logs")))
        Assert.Equal("first\n", File.ReadAllText(log))
        if !OperatingSystem.IsWindows() {
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute,
                File.GetUnixFileMode(state))
        }
    }

    @Fact
    public async func McpConjunctionSurvivesLateDiscoveryRepeatedResumeAndChildCreate() Task {
        let tools = DiscoverableMcpTools()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(
            RuntimeCore.CreateStandaloneHostProtocolEngine(), tools: tools))
        await using let engine = process.OpenEngine(LaunchConfiguration())
        using let first = engine.OpenConnection(authenticated: true)
        using let second = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(first, "{\"sessionId\":\"mcp-conjunction\",\"availableTools\":[\"server/*\",\"team/*\"]}")
        let parent = engine.FindSession("mcp-conjunction")!!
        let work = TurnRunWork(ScriptedModelClient.Config(), ScriptedModelClient(engine.Clock, []ModelScript{}), ContinuationState())
        let cache = PreparedPromptCache()
        let token = CancellationToken.None
        let offered Func[SessionScope, Task[[]string]] = async (session) -> {
            let capture = await session.Route!!.PromptInputs.CaptureAsync(work, nil, nil, token)
            return cache.Prepare(capture).Tools.GetValueOrDefault().EnumerateArray()
                .Select(tool -> tool.GetProperty("function").GetProperty("name").GetString()!!).ToArray()
        }
        let resume Func[string, Task[JsonElement]] = tail -> SessionResume.ResumeAsync(second,
            JsonElement.Parse("{\"sessionId\":\"mcp-conjunction\",\"disableResume\":true" + tail + "}"), token)

        let firstResume = (await resume(",\"availableTools\":[\"display/*\",\"team/tools/read\"]")).GetProperty("sessionConfiguration")
        Assert.Equal("[]", firstResume.GetProperty("availableTools").GetRawText())
        Assert.False(firstResume.TryGetProperty("droppedAvailableTools", out _))
        Assert.Empty(await offered(parent))
        let prompt = cache.Prepare(await parent.Route!!.PromptInputs.CaptureAsync(work, nil, nil, token))
        let _ = await resume(",\"availableTools\":[\"team/tools/read\",\"display/*\"]")
        Assert.Same(prompt, cache.Prepare(await parent.Route!!.PromptInputs.CaptureAsync(work, nil, nil, token)))

        tools.Discover()
        let adopt = "{\"sessionId\":\"mcp-conjunction\",\"availableTools\":[]}"
        let discovered = (await CreateAsync(first, adopt)).GetProperty("sessionConfiguration")
        Assert.Equal("[\"alias_match\",\"correct_split\"]", discovered.GetProperty("activeTools").GetRawText())
        Assert.Equal([]string{"alias_match", "correct_split"}, await offered(parent))
        let repeated = (await resume(",\"availableTools\":[\"mcp:*\"]")).GetProperty("sessionConfiguration")
        Assert.Equal("[]", repeated.GetProperty("availableTools").GetRawText())
        Assert.False(repeated.TryGetProperty("droppedAvailableTools", out _))
        Assert.Equal("[\"alias_match\",\"correct_split\"]", repeated.GetProperty("activeTools").GetRawText())

        let child = await SessionCreate.CreateAsync(first,
            JsonElement.Parse("{\"sessionId\":\"mcp-child\",\"availableTools\":[\"mcp:*\"],\"excludedTools\":[\"display/*\"]}"),
            token, creator: parent)
        Assert.Equal("[\"correct_split\"]", child.GetProperty("sessionConfiguration").GetProperty("activeTools").GetRawText())
        Assert.Equal([]string{"correct_split"}, await offered(engine.FindSession("mcp-child")!!))

        tools.RemoveAll()
        let removed = (await CreateAsync(first, adopt)).GetProperty("sessionConfiguration")
        Assert.Equal("[]", removed.GetProperty("activeTools").GetRawText())
        Assert.Empty(await offered(parent))
        tools.Discover()
        let _ = await resume(",\"excludedTools\":[\"server/*\"]")
        Assert.Equal([]string{"correct_split"}, await offered(parent))
        let _ = await resume(",\"availableTools\":[]")
        let wider = (await resume(",\"availableTools\":[\"mcp:*\"]")).GetProperty("sessionConfiguration")
        Assert.Equal("[\"mcp:*\"]", wider.GetProperty("droppedAvailableTools").GetRawText())
        Assert.Empty(await offered(parent))
    }

    @Theory
    @InlineData("[\"builtin:view\",\"builtin:grep\",\"builtin:glob\"]", "builtin:view", "builtin:grep", "builtin:glob")
    @InlineData("[\"mcp:some/*\"]", "mcp:some/foo", "mcp:some/bar", "mcp:some/baz")
    public async func ChildAdoptionProvesContainmentAcrossAllClauses(initial string, common string, first string, second string) Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let owner = engine.OpenConnection(authenticated: true)
        using let peer = engine.OpenConnection(authenticated: true)
        let token = CancellationToken.None
        let _ = await CreateAsync(owner, "{\"sessionId\":\"policy-parent\",\"availableTools\":$initial}")
        let parent = engine.FindSession("policy-parent")!!
        let child = JsonElement.Parse("{\"sessionId\":\"policy-child\",\"availableTools\":[\"$common\",\"$first\"]}")
        let _ = await SessionCreate.CreateAsync(owner, child, token, creator: parent)
        let before = engine.FindSession("policy-child")!!
        let _ = await SessionResume.ResumeAsync(owner, JsonElement.Parse(
            "{\"sessionId\":\"policy-child\",\"disableResume\":true,\"availableTools\":[\"$common\",\"$second\"]}"), token)
        let _ = await SessionResume.ResumeAsync(owner, JsonElement.Parse(
            "{\"sessionId\":\"policy-parent\",\"disableResume\":true,\"availableTools\":[\"$common\"]}"), token)
        let result = await SessionCreate.CreateAsync(peer, child, token, creator: parent)
        Assert.Equal("[\"$common\"]", result.GetProperty("sessionConfiguration").GetProperty("availableTools").GetRawText())
        Assert.Same(before, engine.FindSession("policy-child"))
    }

    @Fact
    public async func RedundantWiderResumesDoNotChangeThePredicateOrPromptCacheKey() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let owner = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(owner, "{\"sessionId\":\"stable-policy\",\"availableTools\":[\"builtin:view\"]}")
        let route = engine.FindSession("stable-policy")!!.Route!!
        let work = TurnRunWork(ScriptedModelClient.Config(), ScriptedModelClient(engine.Clock, []ModelScript{}), ContinuationState())
        let cache = PreparedPromptCache()
        let baseline = cache.Prepare(await route.PromptInputs.CaptureAsync(work, nil, nil, CancellationToken.None))

        for i in 0 ... 1000 {
            route.Tools.Policy = route.Tools.Policy.Narrow(ImmutableArray.Create("builtin:view", "custom:added-$i"),
                ImmutableArray[string].Empty)
        }
        Assert.Equal("builtin:view", Assert.Single(Assert.Single(route.Tools.Policy.AllowLists)))
        Assert.Same(baseline, cache.Prepare(await route.PromptInputs.CaptureAsync(work, nil, nil, CancellationToken.None)))
    }

    @Fact
    public async func PromptMcpDiscoveryReleasesBothLocksAndUsesTheLatestPolicy() Task {
        let tools = DiscoverableMcpTools()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(
            RuntimeCore.CreateStandaloneHostProtocolEngine(), tools: tools))
        await using let engine = process.OpenEngine(LaunchConfiguration())
        using let first = engine.OpenConnection(authenticated: true)
        using let second = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(first, "{\"sessionId\":\"gated-discovery\",\"availableTools\":[]}")
        let route = engine.FindSession("gated-discovery")!!.Route!!
        let token = CancellationToken.None
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var calls = 0
        tools.Discovering = id -> {
            if id == "gated-discovery" && Interlocked.Increment(ref calls) == 1 {
                entered.SetResult()
                release.Task.WaitAsync(TestWatchdog.Timeout).GetAwaiter().GetResult()
            }
        }
        let work = TurnRunWork(ScriptedModelClient.Config(), ScriptedModelClient(engine.Clock, []ModelScript{}), ContinuationState())
        let capture = Task.Run[PromptCapture](() -> route.PromptInputs.CaptureAsync(work, nil, nil, token))
        try {
            await entered.Task.WaitAsync(TestWatchdog.Timeout)
            let unrelated = Task.Run[JsonElement](() ->
                CreateAsync(second, "{\"sessionId\":\"unrelated-discovery\",\"availableTools\":[]}"))
            let _ = await unrelated.WaitAsync(TestWatchdog.Timeout)
            let changed = Task.Run(async () -> {
                using let owner = LockOwnerScope.Enter()
                using let write = await route.StateLock.AcquireWriteAsync("update tool policy during discovery", token)
                lock engine.SessionGate {
                    route.Tools.Policy = route.Tools.Policy.Narrow(default(ImmutableArray[string]), ImmutableArray.Create("mcp:server/*"))
                }
            })
            await changed.WaitAsync(TestWatchdog.Timeout)
            Assert.False(capture.IsCompleted)
        } finally { release.TrySetResult() }
        let result = await capture.WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(1, calls)
        Assert.Equal("mcp:server/*", Assert.Single(result.Document.GetProperty("denyTools").EnumerateArray()).GetString())
    }

    @Theory
    @InlineData("identical", 2)
    @InlineData("changes-once", 3)
    @InlineData("setup-churn", 3)
    @InlineData("refresh-churn", 4)
    public async func PromptMcpDiscoveryMakesProgressWhenHostRepublishesTools(scenario string, expectedCalls int32) Task {
        let tools = DiscoverableMcpTools()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(
            RuntimeCore.CreateStandaloneHostProtocolEngine(), tools: tools))
        await using let engine = process.OpenEngine(LaunchConfiguration())
        using let connection = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(connection, "{\"sessionId\":\"republished-discovery\",\"availableTools\":[\"custom:*\"]}")
        let session = engine.FindSession("republished-discovery")!!
        let route = session.Route!!
        let definition Func[string, string] = description ->
            "{\"tools\":[{\"name\":\"lookup\",\"description\":\"$description\"}]}"
        let _ = await ExternalToolCall(connection, session, ExternalToolRpc.SetMethod, definition("original"))
        var calls = 0
        tools.Discovering = id -> {
            Assert.Equal(session.PublicId, id)
            let attempt = Interlocked.Increment(ref calls)
            Assert.True(attempt <= expectedCalls, "Unexpected extra MCP discovery attempt.")
            let description = switch scenario {
                case "changes-once": "updated"
                case "setup-churn": "updated-$attempt"
                case "refresh-churn" when attempt > 1: "updated-$attempt"
                default: "original"
            }
            let _ = ExternalToolCall(connection, session, ExternalToolRpc.SetMethod, definition(description))
                .WaitAsync(TestWatchdog.Timeout).GetAwaiter().GetResult()
        }
        let model = ScriptedModelClient(engine.Clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        let work = TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState())
        using let run = route.QueueAndTurn.Cancellation.BeginRun()
        let result = await Task.Run[RunResult](() -> route.TurnDriver.RunAsync(work, run)).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(expectedCalls, calls)
        if scenario is ("setup-churn" or "refresh-churn") {
            let failed = Assert.IsType[RunResult.Failed](result)
            Assert.Contains("External tool definitions kept changing during MCP discovery", failed.Message)
            Assert.Empty(model.Calls)
        } else {
            Assert.IsType[RunResult.Completed](result)
            Assert.Single(model.Calls)
        }
    }

    private class DiscoverableMcpTools : IToolHandlers {
        private var candidates JsonElement = JsonElement.Parse("[]")
        internal var Discovering Action[string]? = nil
        public prop FeatureId string -> "discoverable-mcp-fixture"
        public func ValidateSessionTools(available IReadOnlyList[string], excluded IReadOnlyList[string], external JsonElement) {}

        public func BuildSessionToolSurface(sessionId string, available IReadOnlyList[string], excluded IReadOnlyList[string],
                                            external JsonElement) JsonElement {
            Assert.Equal("mcp:*", Assert.Single(available))
            Assert.Empty(excluded)
            Discovering?.Invoke(sessionId)
            return candidates
        }

        internal func Discover() {
            candidates = JsonElement.Parse("[" + string.Join(",", []string{
                Candidate("alias_match", "server", "display", "scan"),
                Candidate("wrong_alias", "different", "display", "scan"),
                Candidate("correct_split", "team", "team", "tools/read"),
                Candidate("wrong_split", "team/tools", "team/tools", "read")
            }) + "]")
        }

        internal func RemoveAll() { candidates = JsonElement.Parse("[]") }

        private func Candidate(name string, server string, display string, tool string) string ->
            "{\"name\":\"$name\",\"server\":\"$server\",\"serverDisplayName\":\"$display\"," +
            "\"serverTool\":\"$tool\",\"definition\":{\"type\":\"function\",\"function\":{\"name\":\"$name\"}}}"
    }

    @Fact
    public async func AttachUsesOnlyTheLiveRegistryAndRefreshesTheHandle() Task {
        using let directory = TestTempDirectory("live-attach")
        await using let engine = OpenTestEngine(dataDirectory: directory.Path)
        let files = engine.SessionStateFiles!!
        let reads = List[string]()
        files.BeforeReadForTest = path -> reads.Add(path)
        using let connection = engine.OpenConnection(authenticated: true)
        let token = CancellationToken.None
        let cold = Path.Combine(engine.SessionStateRoot!!, "cold-only")
        let _ = Directory.CreateDirectory(cold)
        File.WriteAllText(Path.Combine(cold, "session.yaml"), "id: cold-only\n")
        File.WriteAllText(Path.Combine(cold, PersistenceLayout.SessionEvents), "")
        let missing = await engine.AttachLiveSessionAsync("cold-only", connection, token)
        Assert.Equal("not_found", missing.Status)
        Assert.Null(missing.Handle)
        Assert.Empty(reads)

        await using let session = engine.OpenSession(token, publicId: "non-live")
        let attached = (await engine.AttachLiveSessionAsync("non-live", connection, token)).Handle!!
        using let refreshed = (await engine.AttachLiveSessionAsync("non-live", connection, token)).Handle!!
        attached.Dispose()
        Assert.NotSame(attached, refreshed)
        Assert.Same(session, refreshed.Session)
        Assert.True(refreshed.IsAttached)
        Assert.Empty(reads)
        Assert.NotNull(await files.StatAsync("cold-only", token))
        using let transcript = await files.OpenTranscriptAsync("cold-only", token)
        Assert.Equal(0L, transcript.Length)
        Assert.Equal([]string{cold, Path.Combine(cold, PersistenceLayout.SessionEvents)}, reads.ToArray())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func CreateFeatureFlagOptionsRequireWireOptIn(experimental bool) Task {
        using let directory = TestTempDirectory("create-flags")
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), dataDirectory: directory.Path)
        using let connection = engine.OpenConnection(authenticated: true)
        let pipe = Pipe()
        let replies = Channel.CreateUnbounded[JsonElement]()
        let serving = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, CaptureFrames(replies),
            engine.Clock, () -> {}, CancellationToken.None)
        try {
            let connect = if experimental { "{\"experimental\":true}" } else { "{}" }
            await WriteFlagFrameAsync(pipe.Writer, 0, "connect", connect)
            Assert.True((await ReadFlagReplyAsync(replies.Reader)).GetProperty("result").GetProperty("ok").GetBoolean())

            let invalid = if experimental {
                []string{"\"isExperimentalMode\":\"true\"", "\"featureFlags\":true",
                    "\"featureFlags\":{\"THINKING_DISPLAY_UPDATES\":1}"}
            } else {
                []string{"\"isExperimentalMode\":true", "\"featureFlags\":{\"THINKING_DISPLAY_UPDATES\":true}"}
            }
            for i in Enumerable.Range(0, invalid.Length) {
                await WriteFlagFrameAsync(pipe.Writer, i + 1, "session.create",
                    "{\"sessionId\":\"create-flags\",\"availableTools\":[],${invalid[i]}}")
                let reply = await ReadFlagReplyAsync(replies.Reader)
                Assert.Equal(i + 1, reply.GetProperty("id").GetInt32())
                let error = reply.GetProperty("error")
                Assert.Equal(if experimental { -32602 } else { -32020 }, error.GetProperty("code").GetInt32())
                if !experimental {
                    Assert.Equal(if i == 0 { "isExperimentalMode" } else { "featureFlags" },
                        error.GetProperty("data").GetProperty("field").GetString())
                }
                Assert.Null(engine.FindSession("create-flags"))
            }

            if experimental {
                await WriteFlagFrameAsync(pipe.Writer, 4, "session.create",
                    "{\"sessionId\":\"create-flags\",\"availableTools\":[],\"isExperimentalMode\":true,\"featureFlags\":{\"THINKING_DISPLAY_UPDATES\":true,\"GITHUB_COPILOT_PROVIDER\":true}}")
                let _ = AssertCreateReply(await ReadFlagReplyAsync(replies.Reader), 4)
                AssertSessionEvent(await ReadFlagReplyAsync(replies.Reader), "create-flags", "session.start")
                await WriteFlagFrameAsync(pipe.Writer, 5, "session.featureFlags.read", "{\"sessionId\":\"create-flags\"}")
                let state = (await ReadFlagReplyAsync(replies.Reader)).GetProperty("result")
                let flags = state.GetProperty("flags")
                Assert.Equal(0L, state.GetProperty("revision").GetInt64())
                Assert.True(flags.GetProperty("AUTOPILOT_NO_PROGRESS_STOP").GetBoolean())
                Assert.True(flags.GetProperty("THINKING_DISPLAY_UPDATES").GetBoolean())
                Assert.False(flags.GetProperty("GITHUB_COPILOT_PROVIDER").GetBoolean())
            }
        } finally {
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    @Fact
    public async func FeatureFlagMethodsMatchWireGoldensAndRejectInvalidInput() Task {
        using let directory = TestTempDirectory("flag-goldens")
        File.WriteAllText(directory.ChildPath("settings.json"),
            "{\"enabledFeatureFlags\":{\"GITHUB_COPILOT_PROVIDER\":true,\"TOOL_SEARCH\":true}}")
        await using let engine = OpenTestEngine(dataDirectory: directory.Path, configSources: []string{directory.Path})
        using let connection = engine.OpenConnection(authenticated: true)
        await using let session = engine.OpenSession(CancellationToken.None, hostBase: Dictionary[string, bool](),
            publicId: "flag-goldens", suppressStart: true)
        let pipe = Pipe()
        let replies = Channel.CreateUnbounded[JsonElement]()
        let serving = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, CaptureFrames(replies),
            engine.Clock, () -> {}, CancellationToken.None)
        try {
            await WriteFlagFrameAsync(pipe.Writer, 0, "connect", "{\"experimental\":true}")
            let _ = AssertCreateReply(await ReadFlagReplyAsync(replies.Reader), 0)

            let golden = Path.Combine(RepoPaths.FindRepoRoot(), "test", "Galaxy.Base.Tests", "Goldens",
                "feature-flags-list-metadata.result.golden.json")
            let baseline = "\"CLAUDE_AGENT_PROVIDER\":false,\"GITHUB_COPILOT_PROVIDER\":true,\"TOOL_SEARCH\":true"
            let binding = "\"sessionId\":\"flag-goldens\""
            let configure = "{$binding,\"overrides\":{\"GaLaXy_BuIlTiN_ToOl_DeFeRrAl\":true,\"UNKNOWN\":true}}"
            let patch = "{$binding,\"overrides\":{\"THINKING_DISPLAY_UPDATES\":false}}"
            let configured = "$baseline,\"BUILTIN_TOOL_DEFERRAL\":true"
            let patched = "$configured,\"THINKING_DISPLAY_UPDATES\":false"
            let calls = [](string, string, string){
                ("featureFlags.listMetadata", "{}", File.ReadAllText(golden)),
                ("featureFlags.resolveStartupGates", "{}", "{\"flags\":{\"CLAUDE_AGENT_PROVIDER\":false,\"GITHUB_COPILOT_PROVIDER\":true}}"),
                ("featureFlags.resolve",
                    "{\"isExperimentalMode\":true,\"base\":{\"tool_search\":false,\"STABLE_MODE_TOOLS\":true,\"CLAUDE_AGENT_PROVIDER\":true}," +
                    "\"overrides\":{\"gAlAxY_StAbLe_MoDe_ToOlS\":false,\"GITHUB_COPILOT_PROVIDER\":false,\"UNKNOWN\":true}}",
                    "{\"flags\":{$baseline,\"STABLE_MODE_TOOLS\":false}}"),
                ("session.featureFlags.read", "{$binding}", "{\"flags\":{$baseline},\"revision\":0}"),
                ("session.featureFlags.configure", configure, "{\"flags\":{$configured},\"revision\":1}"),
                ("session.featureFlags.update", patch, "{\"flags\":{$patched},\"revision\":2}"),
                ("session.featureFlags.update", patch, "{\"flags\":{$patched},\"revision\":3}"),
                ("session.featureFlags.update", "{$binding,\"overrides\":{\"UNKNOWN\":true}}", "{\"flags\":{$patched},\"revision\":4}"),
                ("session.featureFlags.configure", "{$binding}", "{\"flags\":{$baseline},\"revision\":5}"),
                ("session.featureFlags.read", "{$binding,\"revision\":0}", "{\"flags\":{$baseline},\"revision\":5}"),
                ("session.featureFlags.read", "{$binding,\"revision\":9223372036854775807}", "{\"flags\":{$baseline},\"revision\":5}")
            }
            var id = 1
            for (method, args, expected) in calls {
                await WriteFlagFrameAsync(pipe.Writer, id, method, args)
                AssertFlagResult(await ReadFlagReplyAsync(replies.Reader), id, expected)
                id++
            }

            let invalid = [](string, string){
                ("session.featureFlags.update", "{$binding,\"overrides\":{\"BUILTIN_TOOL_DEFERRAL\":true,\"UNKNOWN\":1}}"),
                ("session.featureFlags.configure", "{$binding,\"overrides\":null}"),
                ("session.featureFlags.read", "{$binding,\"revision\":null}"),
                ("session.featureFlags.read", "{$binding,\"revision\":-1}"),
                ("session.featureFlags.read", "{$binding,\"revision\":1.5}"),
                ("session.featureFlags.read", "{$binding,\"revision\":9223372036854775808}")
            }
            for (method, args) in invalid {
                await WriteFlagFrameAsync(pipe.Writer, id, method, args)
                let reply = await ReadFlagReplyAsync(replies.Reader)
                Assert.Equal(id, reply.GetProperty("id").GetInt32())
                Assert.Equal(-32602, reply.GetProperty("error").GetProperty("code").GetInt32())
                id++
            }
            await WriteFlagFrameAsync(pipe.Writer, id, "session.featureFlags.read", "{$binding}")
            AssertFlagResult(await ReadFlagReplyAsync(replies.Reader), id, "{\"flags\":{$baseline},\"revision\":5}")
        } finally {
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    private func AssertFlagResult(reply JsonElement, id int32, expected string) {
        let result = AssertCreateReply(reply, id)
        Assert.True(JsonElement.DeepEquals(JsonElement.Parse(expected), result), reply.GetRawText())
    }

    @Fact
    public async func FeatureFlagRevisionReadFollowsConfigureButNotSessionReuse() Task {
        using let directory = TestTempDirectory("flag-read")
        await using let engine = OpenTestEngine(dataDirectory: directory.Path)
        using let connection = engine.OpenConnection(authenticated: true)
        await using let session = engine.OpenSession(CancellationToken.None, publicId: "flag-read", suppressStart: true)
        let pipe = Pipe()
        let replies = Channel.CreateUnbounded[JsonElement]()
        let serving = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, CaptureFrames(replies),
            engine.Clock, () -> {}, CancellationToken.None)
        try {
            await WriteFlagFrameAsync(pipe.Writer, 0, "connect", "{\"experimental\":true}")
            let handshake = await ReadFlagReplyAsync(replies.Reader)
            Assert.True(handshake.TryGetProperty("result", out let connected), handshake.GetRawText())
            let features = connected.GetProperty("features").EnumerateArray().Select(f -> f.GetString()).ToArray()
            Assert.Contains("featureFlags", features)
            Assert.Contains("session.featureFlags", features)
            await WriteFlagFrameAsync(pipe.Writer, 1, "session.featureFlags.configure",
                "{\"sessionId\":\"flag-read\",\"overrides\":{\"THINKING_DISPLAY_UPDATES\":true,\"GITHUB_COPILOT_PROVIDER\":true}}")
            let configured = (await ReadFlagReplyAsync(replies.Reader)).GetProperty("result")
            let revision = configured.GetProperty("revision").GetInt64()
            Assert.True(configured.GetProperty("flags").GetProperty("THINKING_DISPLAY_UPDATES").GetBoolean())
            Assert.False(configured.GetProperty("flags").GetProperty("GITHUB_COPILOT_PROVIDER").GetBoolean())

            let equal = "{\"sessionId\":\"flag-read\",\"revision\":$revision}"
            let configuring = CreateSignal()
            session.FeatureFlags.WaitRegisteredForTest = configuring
            await WriteFlagFrameAsync(pipe.Writer, 3, "session.featureFlags.read", equal)
            await configuring.Task.WaitAsync(watchdog)
            await WriteFlagFrameAsync(pipe.Writer, 4, "ping", "{}")
            Assert.Equal(4, (await ReadFlagReplyAsync(replies.Reader)).GetProperty("id").GetInt32())
            await WriteFlagFrameAsync(pipe.Writer, 5, "session.featureFlags.configure", "{\"sessionId\":\"flag-read\"}")
            let first = await ReadFlagReplyAsync(replies.Reader)
            let second = await ReadFlagReplyAsync(replies.Reader)
            Assert.NotEqual(first.GetProperty("id").GetInt32(), second.GetProperty("id").GetInt32())
            for reply in []JsonElement{first, second} {
                Assert.Contains(reply.GetProperty("id").GetInt32(), []int32{3, 5})
                let result = reply.GetProperty("result")
                Assert.Equal(revision + 1L, result.GetProperty("revision").GetInt64())
                Assert.False(result.GetProperty("flags").GetProperty("THINKING_DISPLAY_UPDATES").GetBoolean())
            }

            let latest = revision + 1L
            let cancelling = CreateSignal()
            session.FeatureFlags.WaitRegisteredForTest = cancelling
            await WriteFlagFrameAsync(pipe.Writer, 6, "session.featureFlags.read", "{\"sessionId\":\"flag-read\",\"revision\":$latest}")
            await cancelling.Task.WaitAsync(watchdog)
            let waiting = CreateSignal()
            session.FeatureFlags.WaitRegisteredForTest = waiting
            await WriteFlagFrameAsync(pipe.Writer, 8, "session.featureFlags.read", "{\"sessionId\":\"flag-read\",\"revision\":$latest}")
            await waiting.Task.WaitAsync(watchdog)
            await WriteFlagFrameAsync(pipe.Writer, 7, "ping", "{}")
            Assert.Equal(7, (await ReadFlagReplyAsync(replies.Reader)).GetProperty("id").GetInt32())
            let cancel = "{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":6}}\n"
            let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(cancel)).AsTask().WaitAsync(watchdog)
            let cancelled = await ReadFlagReplyAsync(replies.Reader)
            Assert.Equal(6, cancelled.GetProperty("id").GetInt32())
            Assert.Equal(-32800, cancelled.GetProperty("error").GetProperty("code").GetInt32())
            Assert.Equal("Revision read cancelled", cancelled.GetProperty("error").GetProperty("message").GetString())
            Assert.Equal(latest, session.FeatureFlags.Snapshot().Revision)

            await WriteFlagFrameAsync(pipe.Writer, 9, "ping", "{}")
            Assert.Equal(9, (await ReadFlagReplyAsync(replies.Reader)).GetProperty("id").GetInt32())
            using let shutdown = CancellationTokenSource(watchdog)
            await session.ShutdownAsync(SessionShutdownKind.ServerShutdown, shutdown.Token)
            Assert.Null(engine.SessionFlags.Find(session.PublicId))
            await using let replacement = engine.OpenSession(CancellationToken.None, publicId: "flag-read", suppressStart: true)
            let closed = await ReadFlagReplyAsync(replies.Reader)
            Assert.Equal(8, closed.GetProperty("id").GetInt32())
            Assert.Equal(-32603, closed.GetProperty("error").GetProperty("code").GetInt32())
            Assert.Contains("flag-read", closed.GetProperty("error").GetProperty("message").GetString())
            await WriteFlagFrameAsync(pipe.Writer, 10, "session.featureFlags.read", "{\"sessionId\":\"flag-read\"}")
            Assert.Equal(0L, AssertCreateReply(await ReadFlagReplyAsync(replies.Reader), 10).GetProperty("revision").GetInt64())
        } finally {
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func FeatureFlagReadKeepsFirstConfigureCommitWhenCancelOrDisposalFollows(dispose bool) Task {
        let flags = SessionFeatureFlags(ImmutableDictionary[string, bool].Empty, nil)
        using let cancel = CancellationTokenSource()
        var pending Task[FeatureFlagSnapshot?]? = nil
        var committed FeatureFlagSnapshot? = nil
        let patch = Dictionary[string, bool]{["THINKING_DISPLAY_UPDATES"] = true}
        using let observer = flags.Observe(state -> {
            // Hold the service gate through both outcomes, so the reader cannot sample the new state afterward.
            pending = flags.ReadAsync(state.Revision, cancel.Token)
            committed = flags.Configure(patch)
            let _ = flags.Configure(nil)
            if dispose { flags.Destroy() } else { cancel.Cancel() }
        })
        let _ = flags.ApplyOverrides(Dictionary[string, bool]())
        let actual = await pending!!.WaitAsync(watchdog)
        Assert.Same(committed, actual)
        Assert.True(actual!!.IsEnabled("THINKING_DISPLAY_UPDATES"))
    }

    private async func WriteFlagFrameAsync(writer PipeWriter, id int32, method string, body string) Task {
        let request = "{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"$method\",\"params\":$body}\n"
        let _ = await writer.WriteAsync(Encoding.UTF8.GetBytes(request)).AsTask().WaitAsync(watchdog)
    }

    private func ReadFlagReplyAsync(reader ChannelReader[JsonElement]) Task[JsonElement] ->
        reader.ReadAsync().AsTask().WaitAsync(watchdog)

    @Theory
    @InlineData("{\"sessionId\":\"create-test\"}", "Missing required field 'availableTools'.", -32602)
    @InlineData("{\"permissionMode\":\"unknown\",\"sessionId\":\"invalid/id\"}", "Invalid permissionMode 'unknown'. Supported values are: manual, assisted, allow-all.", -32602)
    @InlineData("{\"sessionId\":\"a/b\",\"availableTools\":[]}", "Rejected session.create request with invalid sessionId: a/b", -32602)
    @InlineData("{\"availableTools\":[],\"verbosity\":\"loud\"}", "Invalid verbosity 'loud'. Supported values are: low, medium, high.", -32602)
    @InlineData("{\"availableTools\":[],\"errorCodesToRetry\":[\"x\"]}", "errorCodesToRetry[0] must be an HTTP status or an ascending HTTP status range.", -32602)
    public async func CreateRejectsInvalidOptionsWithoutBuilding(body string, message string, code int32) Task {
        using let host = GatedConstructionHost(false)
        using let directory = TestTempDirectory("create-validation")
        await using let engine = OpenTestEngine(host, dataDirectory: directory.Path)
        using let connection = engine.OpenConnection(authenticated: true)
        let pipe = Pipe()
        let replies = Channel.CreateUnbounded[JsonElement]()
        let sink = InProcessFrameSink(frame -> { let _ = replies.Writer.TryWrite(JsonElement.Parse(frame.Span)) })
        let serving = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, sink, engine.Clock, () -> {}, CancellationToken.None)
        try {
            let connect = "{\"jsonrpc\":\"2.0\",\"id\":0,\"method\":\"connect\",\"params\":{\"experimental\":true}}\n"
            let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(connect)).AsTask().WaitAsync(watchdog)
            let handshake = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.True(handshake.GetProperty("result").GetProperty("ok").GetBoolean())
            let request = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session.create\",\"params\":$body}\n"
            let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(request)).AsTask().WaitAsync(watchdog)
            let response = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            let error = response.GetProperty("error")
            Assert.Equal(code, error.GetProperty("code").GetInt32())
            Assert.Equal(message, error.GetProperty("message").GetString())
            Assert.False(host.Constructing.Task.IsCompleted)
            Assert.Empty(engine.SnapshotSessionsForShutdown())
        } finally {
            host.Release.TrySetResult()
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    @Theory
    @InlineData("[]", nil)
    @InlineData("[\"builtin:view\"]", "view")
    public async func CreateAppliesTheExplicitToolPolicy(available string, expected string?) Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        let options = "{\"sessionId\":\"tool-policy\",\"availableTools\":$available,\"infiniteSessions\":false}"
        let result = await CreateAsync(connection, options)
        let route = engine.FindSession("tool-policy")!!.Route!!
        let clock = engine.Clock
        let work = TurnRunWork(ScriptedModelClient.Config(), ScriptedModelClient(clock, []ModelScript{}), ContinuationState())
        let captured = await SessionPromptInputs(route, JsonElement.Parse(options), _ -> nil)
            .CaptureAsync(work, nil, nil, CancellationToken.None)
        let offered = PreparedPromptCache().Prepare(captured).Tools.GetValueOrDefault()
        let active = result.GetProperty("sessionConfiguration").GetProperty("activeTools")
        Assert.Equal(JsonValueKind.Array, offered.ValueKind)
        if expected == nil {
            Assert.Empty(offered.EnumerateArray())
            Assert.Empty(active.EnumerateArray())
        } else {
            Assert.Equal(expected, Assert.Single(offered.EnumerateArray()).GetProperty("function").GetProperty("name").GetString())
            Assert.Equal(expected, Assert.Single(active.EnumerateArray()).GetString())
        }
    }

    @Theory
    @InlineData("[{\"name\":\"twice\",\"description\":\"first\"},{\"name\":\"twice\",\"description\":\"second\"}]",
        "Duplicate external tool name 'twice'.")
    @InlineData("[{\"name\":\"a b\",\"description\":\"invalid\"}]",
        "External tool name must be non-empty and contain only ASCII letters, digits, '_' or '-'.")
    @InlineData("[{\"name\":\"view\",\"description\":\"conflict\"}]",
        "External tool \"view\" conflicts with a built-in tool of the same name. Set overridesBuiltInTool: true to explicitly override it.")
    public async func InvalidExternalToolCreateLeavesNoRoute(tools string, message string) Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        let id = "bad-tool"
        let error = await Assert.ThrowsAsync[StructuredRequestException](() -> CreateAsync(connection,
            "{\"sessionId\":\"$id\",\"availableTools\":[\"builtin:view\",\"custom:*\"],\"tools\":$tools}"))
        Assert.Equal(message, error.Message)
        Assert.Null(engine.FindSession(id))
        Assert.Empty(engine.SnapshotSessionsForShutdown())
        let retried = await CreateAsync(connection, "{\"sessionId\":\"$id\",\"availableTools\":[]}")
        Assert.Equal(id, retried.GetProperty("sessionId").GetString())
    }

    @Fact
    public async func ExperimentalToolMethodsRejectClientsWithoutOptInBeforeMutation() Task {
        using let directory = TestTempDirectory("tool-opt-in")
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), dataDirectory: directory.Path)
        using let connection = engine.OpenConnection(authenticated: true)
        let pipe = Pipe()
        let replies = Channel.CreateUnbounded[JsonElement]()
        let serving = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, CaptureFrames(replies),
            engine.Clock, () -> {}, CancellationToken.None)
        try {
            await WriteFlagFrameAsync(pipe.Writer, 0, "connect", "{}")
            Assert.True((await ReadFlagReplyAsync(replies.Reader)).GetProperty("result").GetProperty("ok").GetBoolean())
            await WriteFlagFrameAsync(pipe.Writer, 1, "session.create",
                "{\"sessionId\":\"tool-opt-in\",\"availableTools\":[\"custom:*\"]," +
                "\"tools\":[{\"name\":\"lookup\",\"description\":\"Keep this tool\"}]}")
            let _ = AssertCreateReply(await ReadFlagReplyAsync(replies.Reader), 1)
            AssertSessionEvent(await ReadFlagReplyAsync(replies.Reader), "tool-opt-in", "session.start")
            let methods = []string{"session.tools.set", "session.tools.getCurrentMetadata", "tools.list"}
            let bodies = []string{"{\"sessionId\":\"tool-opt-in\",\"tools\":[]}", "{\"sessionId\":\"tool-opt-in\"}", "{}"}
            for index in 0 ... methods.Length {
                await WriteFlagFrameAsync(pipe.Writer, index + 2, methods[index], bodies[index])
                let reply = await ReadFlagReplyAsync(replies.Reader)
                Assert.Equal(index + 2, reply.GetProperty("id").GetInt32())
                Assert.Equal(-32020, reply.GetProperty("error").GetProperty("code").GetInt32())
            }
            let session = engine.FindSession("tool-opt-in")!!
            let metadata = await ExternalToolCall(connection, session, "session.tools.getCurrentMetadata", "{}")
            Assert.Equal("lookup", Assert.Single(metadata.GetProperty("tools").EnumerateArray()).GetProperty("name").GetString())
            Assert.DoesNotContain(session.Route!!.Events.TailEphemeral(), entry -> entry.Type == "session.tools_updated")
        } finally {
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    @Fact
    public async func UnboundToolUpdateInvalidatesMetadataWhileToolListingUsesConfiguredDefault() Task {
        using let directory = TestTempDirectory("unbound-tool-default")
        File.WriteAllText(directory.ChildPath("settings.json"), "{\"model\":\"test/gpt-6.3-astra\"}")
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), dataDirectory: directory.Path,
            configSources: []string{directory.Path})
        using let connection = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(connection, "{\"sessionId\":\"unbound-tools\",\"availableTools\":[\"custom:*\"]}")
        let session = engine.FindSession("unbound-tools")!!
        Assert.Null(session.ModelSelection.Identity)

        // The server reads the new provider configuration without binding the existing session.
        File.WriteAllText(directory.ChildPath("providers.json"),
            "{\"providers\":[{\"name\":\"test\",\"type\":\"openai\",\"baseUrl\":\"https://provider.invalid\",\"apiKey\":\"test-only\"}]," +
            "\"models\":[{\"provider\":\"test\",\"id\":\"chat-latest\"},{\"provider\":\"test\",\"id\":\"gpt-6.3-astra\"}]}")
        let _ = await ExternalToolCall(connection, session, ExternalToolRpc.SetMethod,
            "{\"tools\":[{\"name\":\"lookup\",\"description\":\"New external tool\"}]}")
        let update = Assert.Single(session.Route!!.Events.TailEphemeral().Where(entry -> entry.Type == "session.tools_updated"))
        Assert.Equal("", update.Snapshot().Data.GetProperty("model").GetString())
        let metadata = await ExternalToolCall(connection, session, "session.tools.getCurrentMetadata", "{}")
        Assert.Equal("lookup", Assert.Single(metadata.GetProperty("tools").EnumerateArray()).GetProperty("name").GetString())

        let defaultList = await ExternalToolCall(connection, nil, "tools.list", "{}")
        let explicitList = await ExternalToolCall(connection, nil, "tools.list", "{\"model\":\"test/gpt-6.3-astra\"}")
        let otherList = await ExternalToolCall(connection, nil, "tools.list", "{\"model\":\"test/chat-latest\"}")
        Assert.True(JsonElement.DeepEquals(explicitList, defaultList))
        Assert.False(JsonElement.DeepEquals(otherList, defaultList))
    }

    @Fact
    public async func ExternalToolReplacementIsAtomicAndScopedToItsConnection() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let first = engine.OpenConnection(authenticated: true)
        using let second = engine.OpenConnection(authenticated: true)
        let provider = providerOptions.GetProperty("provider").GetRawText()
        let _ = await CreateAsync(first, "{\"sessionId\":\"external-owners\",\"availableTools\":[\"custom:*\"]," +
            "\"model\":\"gpt-4o\",\"provider\":$provider,\"tools\":[{\"name\":\"lookup\",\"description\":\"first\"}]}")
        let session = engine.FindSession("external-owners")!!
        using let attached = second.AttachSession(session)
        let pending = ExternalToolCall(second, session, ExternalToolRpc.SetMethod,
            "{\"tools\":[{\"name\":\"also\",\"description\":\"candidate\"},{\"name\":\"lookup\",\"description\":\"second\"}]}")
        let rejected = await Assert.ThrowsAsync[StructuredRequestException](() -> pending)
        Assert.Contains("already owned by another client", rejected.Message)
        let before = await ExternalToolCall(first, session, "session.tools.getCurrentMetadata", "{}")
        Assert.Equal("first", Assert.Single(before.GetProperty("tools").EnumerateArray()).GetProperty("description").GetString())
        let removed = await ExternalToolCall(first, session, ExternalToolRpc.SetMethod, "{\"tools\":[]}")
        Assert.Equal("{}", removed.GetRawText())
        let update = Assert.Single(session.Route!!.Events.TailEphemeral().Where(record -> record.Type == "session.tools_updated"))
        Assert.Equal("gpt-4o", update.Snapshot().Data.GetProperty("model").GetString())
        let after = await ExternalToolCall(first, session, "session.tools.getCurrentMetadata", "{}")
        Assert.Empty(after.GetProperty("tools").EnumerateArray())
        let _ = await ExternalToolCall(second, session, ExternalToolRpc.SetMethod,
            "{\"tools\":[{\"name\":\"lookup\",\"description\":\"second\"}]}")
        attached.Dispose()
        let detached = await ExternalToolCall(first, session, "session.tools.getCurrentMetadata", "{}")
        Assert.Empty(detached.GetProperty("tools").EnumerateArray())
    }

    @Fact
    public async func WarmResumeAndLiveCreateKeepExternalOwnersAndApplyEveryAllowlist() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let owner = engine.OpenConnection(authenticated: true)
        using let peer = engine.OpenConnection(authenticated: true)
        let id = "warm-external-tools"
        let token = CancellationToken.None
        let _ = await CreateAsync(owner, "{\"sessionId\":\"$id\",\"availableTools\":[\"custom:*\"]}")
        let session = engine.FindSession(id)!!
        let _ = await ExternalToolCall(owner, session, ExternalToolRpc.SetMethod,
            "{\"tools\":[{\"name\":\"owned\",\"description\":\"first\"}]}")
        using let attached = (await engine.AttachLiveSessionAsync(id, peer, token)).Handle!!
        let _ = await ExternalToolCall(peer, session, ExternalToolRpc.SetMethod,
            "{\"tools\":[{\"name\":\"peer\",\"description\":\"second\"}]}")
        using let refreshed = (await engine.AttachLiveSessionAsync(id, peer, token)).Handle!!
        Assert.False(attached.IsAttached)
        let create = "{\"sessionId\":\"$id\",\"availableTools\":[\"custom:*\"]}"
        let adopted = await CreateAsync(peer, create)
        Assert.Equal("[\"owned\",\"peer\"]", adopted.GetProperty("sessionConfiguration").GetProperty("activeTools").GetRawText())

        let _ = await SessionResume.ResumeAsync(peer, JsonElement.Parse(
            "{\"sessionId\":\"$id\",\"disableResume\":true,\"availableTools\":[\"custom:owned\"]}"), token)
        let narrowed = await CreateAsync(owner, create)
        Assert.Equal("[\"owned\"]", narrowed.GetProperty("sessionConfiguration").GetProperty("activeTools").GetRawText())
        let clash = await Assert.ThrowsAsync[StructuredRequestException](() ->
            SessionResume.ResumeAsync(peer, JsonElement.Parse("{\"sessionId\":\"$id\",\"disableResume\":true," +
                "\"tools\":[{\"name\":\"owned\",\"description\":\"takeover\"}]}"), token))
        Assert.Contains("already owned by another client", clash.Message)
        let route = session.Route!!
        lock engine.SessionGate {
            Assert.NotNull(route.Tools.ClaimExternalLocked(route, "owned", owner.ExternalToolOwnerId))
            Assert.NotNull(route.Tools.ClaimExternalLocked(route, "peer", peer.ExternalToolOwnerId))
        }
        let _ = await ExternalToolCall(owner, session, ExternalToolRpc.SetMethod, "{\"tools\":[]}")
        let removed = await CreateAsync(peer, create)
        Assert.Empty(removed.GetProperty("sessionConfiguration").GetProperty("activeTools").EnumerateArray())
    }

    @Fact
    public async func ExternalToolSetDropsReferencesAndNormalizesPatchMetadata() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(connection, "{\"sessionId\":\"normalize-tool\",\"availableTools\":[\"custom:*\"]}")
        let session = engine.FindSession("normalize-tool")!!
        let definitions = "{\"tools\":[" +
            "{\"name\":\"bad_ref\",\"description\":\"reference\",\"parameters\":{\"type\":\"object\",\"allOf\":[{\"$$dynamicRef\":\"#x\"}]}}," +
            "{\"name\":\"bad_flag\",\"description\":\"flag\",\"isTerminal\":\"false\"}," +
            "{\"name\":\"bad_defer\",\"description\":\"defer\",\"overridesBuiltInTool\":true,\"defer\":\"later\"}," +
            "{\"name\":\"apply_patch\",\"description\":\"patch\",\"overridesBuiltInTool\":true," +
            "\"parameters\":{\"description\":\"patch text\",\"type\":\"string\"},\"namespace\":{\"name\":\"bad name\"},\"metadata\":42}]}"
        let _ = await ExternalToolCall(connection, session, ExternalToolRpc.SetMethod, definitions)
        let current = await ExternalToolCall(connection, session, "session.tools.getCurrentMetadata", "{}")
        let patch = Assert.Single(current.GetProperty("tools").EnumerateArray())
        Assert.Equal("apply_patch", patch.GetProperty("name").GetString())
        Assert.False(patch.TryGetProperty("metadata", out _))
        Assert.False(patch.TryGetProperty("namespace", out _))
        Assert.Equal("never", patch.GetProperty("defer").GetString())
        let schema = patch.GetProperty("input_schema")
        Assert.Equal("object", schema.GetProperty("type").GetString())
        Assert.Equal("input", Assert.Single(schema.GetProperty("required").EnumerateArray()).GetString())
        Assert.Equal("{\"description\":\"patch text\",\"type\":\"string\"}",
            schema.GetProperty("properties").GetProperty("input").GetRawText())
        let warnings = session.Route!!.Events.TailEphemeral().Where(item -> item.Type == "session.info")
            .Select(item -> item.Snapshot().Data.GetProperty("message").GetString())
        Assert.Contains(warnings, text -> text != nil && text.Contains("'bad_ref' was dropped"))
        Assert.Contains(warnings, text -> text == "External tool 'bad_flag' was dropped: isTerminal must be a boolean.")
        Assert.Contains(warnings, text -> text == "External tool 'bad_defer' was dropped: defer must be 'auto' or 'never'.")
        Assert.Contains(warnings, text -> text != nil && text.Contains("'apply_patch' has an invalid namespace"))
        let rejected = await Assert.ThrowsAsync[StructuredRequestException](() ->
            ExternalToolCall(connection, session, ExternalToolRpc.SetMethod,
                "{\"tools\":[{\"name\":\"run_program\",\"description\":\"reserved\",\"defer\":\"later\"}]}"))
        Assert.Equal("External tool name 'run_program' is reserved.", rejected.Message)
        let retained = await ExternalToolCall(connection, session, "session.tools.getCurrentMetadata", "{}")
        Assert.Equal("apply_patch", Assert.Single(retained.GetProperty("tools").EnumerateArray()).GetProperty("name").GetString())
    }

    @Fact
    public async func ExternalToolReplacementIsFifoWithoutBlockingAnotherSession() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let first = engine.OpenConnection(authenticated: true)
        using let second = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(first, "{\"sessionId\":\"fifo-tools\",\"availableTools\":[\"custom:*\"]}")
        let _ = await CreateAsync(second, "{\"sessionId\":\"other-tools\",\"availableTools\":[\"custom:*\"]}")
        let session = engine.FindSession("fifo-tools")!!
        let other = engine.FindSession("other-tools")!!
        using let attachment = second.AttachSession(session)
        using let hold = engine.Requests.ReserveToolSet(session.PublicId)
        let install = "{\"tools\":[{\"name\":\"lookup\",\"description\":\"candidate\"}]}"
        let add = ExternalToolCall(first, session, ExternalToolRpc.SetMethod, install)
        let remove = ExternalToolCall(first, session, ExternalToolRpc.SetMethod, "{\"tools\":[]}")
        let claim = ExternalToolCall(second, session, ExternalToolRpc.SetMethod, install)
        Assert.False(add.IsCompleted)
        Assert.False(claim.IsCompleted)
        let _ = await ExternalToolCall(second, other, ExternalToolRpc.SetMethod, install)
        hold.Dispose()
        let _ = await add
        let _ = await remove
        let _ = await claim
        let error = await Assert.ThrowsAsync[StructuredRequestException](() ->
            ExternalToolCall(first, session, ExternalToolRpc.SetMethod, install))
        Assert.Contains("already owned by another client", error.Message)
    }

    @Fact
    public async func ExternalToolOwnersArePrunedWhenClosedOrCollected() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let keeper = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(keeper, "{\"sessionId\":\"live-tools\",\"availableTools\":[\"custom:*\"]}")
        let session = engine.FindSession("live-tools")!!
        let tools = "{\"tools\":[{\"name\":\"direct_tool\",\"description\":\"direct\"}]}"
        using let direct = engine.OpenDirectConnection()
        let _ = await ExternalToolCall(direct, session, ExternalToolRpc.SetMethod, tools)
        direct.Dispose()
        let weak = RegisterAndAbandonTools(engine, session)
        using let timeout = CancellationTokenSource(watchdog)
        while weak.IsAlive {
            GC.Collect()
            if weak.IsAlive { await Task.Delay(TimeSpan.FromMilliseconds(10), timeout.Token) }
        }
        let current = await ExternalToolCall(keeper, session, "session.tools.getCurrentMetadata", "{}")
        Assert.Empty(current.GetProperty("tools").EnumerateArray())
        let _ = await ExternalToolCall(keeper, session, ExternalToolRpc.SetMethod,
            "{\"tools\":[{\"name\":\"direct_tool\",\"description\":\"taken\"},{\"name\":\"collected_tool\",\"description\":\"taken\"}]}")
        Assert.Same(session, engine.FindSession("live-tools"))
    }

    @Fact
    public async func ToolsListWithoutModelUsesTheConfiguredInitialModel() Task {
        using let directory = TestTempDirectory("tool-model")
        File.WriteAllText(directory.ChildPath("settings.json"), "{\"model\":\"test/gpt-5.6-sol\"}")
        File.WriteAllText(directory.ChildPath("providers.json"),
            "{\"providers\":[{\"name\":\"test\",\"type\":\"openai\",\"baseUrl\":\"https://provider.invalid\",\"apiKey\":\"test-only\"}]," +
            "\"models\":[{\"provider\":\"test\",\"id\":\"gpt-5.6-sol\",\"wireModel\":\"gpt-5.6-sol\"}]}")
        await using let engine = OpenTestEngine(configSources: []string{directory.Path})
        using let connection = engine.OpenConnection(authenticated: true)
        let result = Assert.IsType[NativeResult](connection.Dispatch("tools.list", JsonElement.Parse("{}"), nil, CancellationToken.None))
        let tools = (await result.Response.WaitAsync(watchdog)).GetProperty("tools")
        Assert.Contains(tools.EnumerateArray(), item -> item.GetProperty("name").GetString() == "rg")
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func RegisterAndAbandonTools(engine EngineScope, session SessionScope) WeakReference {
        let connection = engine.OpenConnection(authenticated: true)
        let _ = connection.AttachSession(session)
        let pending = Assert.IsType[NativeResult](connection.Dispatch(ExternalToolRpc.SetMethod,
            JsonElement.Parse("{\"tools\":[{\"name\":\"collected_tool\",\"description\":\"weak\"}]}"), session, CancellationToken.None))
        let _ = pending.Response.WaitAsync(watchdog).GetAwaiter().GetResult()
        return WeakReference(connection)
    }

    @Fact
    public async func SessionTeardownClearsDirectRegistrationsOnlyForThatSession() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let owner = engine.OpenConnection(authenticated: true)
        using let direct = engine.OpenDirectConnection()
        let _ = await CreateAsync(owner, "{\"sessionId\":\"disposed-tools\",\"availableTools\":[\"custom:*\"]}")
        let _ = await CreateAsync(owner, "{\"sessionId\":\"retained-tools\",\"availableTools\":[\"custom:*\"]}")
        let disposed = engine.FindSession("disposed-tools")!!
        let retained = engine.FindSession("retained-tools")!!
        let route = disposed.Route!!
        let tools = "{\"tools\":[{\"name\":\"direct_tool\",\"description\":\"direct\"}]}"
        let _ = await ExternalToolCall(direct, disposed, ExternalToolRpc.SetMethod, tools)
        let _ = await ExternalToolCall(direct, retained, ExternalToolRpc.SetMethod, tools)
        await disposed.DisposeAsync().AsTask().WaitAsync(watchdog)
        lock engine.SessionGate {
            Assert.Null(route.Tools.ClaimExternalLocked(route, "direct_tool", direct.ExternalToolOwnerId))
            let retainedRoute = retained.Route!!
            Assert.NotNull(retainedRoute.Tools.ClaimExternalLocked(retainedRoute, "direct_tool", direct.ExternalToolOwnerId))
        }
    }

    @Theory
    @InlineData("remove", "External tool 'view' is no longer available")
    @InlineData("takeover", "External tool 'view' is no longer available")
    @InlineData("keep", "Tool execution failed")
    @InlineData("update", "Tool execution failed")
    @InlineData("late", "Tool 'lookup' does not exist. Available tools that can be called are view.")
    public async func ExternalOverrideIsClaimedAtCallStartAndNeverFallsThrough(change string, message string) Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        using let peer = engine.OpenConnection(authenticated: true)
        let definition = "{\"name\":\"view\",\"description\":\"client override\",\"overridesBuiltInTool\":true}"
        let _ = await CreateAsync(connection, "{\"sessionId\":\"removed-override\",\"availableTools\":[\"builtin:view\",\"custom:*\"]," +
            "\"tools\":[$definition]}")
        let session = engine.FindSession("removed-override")!!
        using let attached = peer.AttachSession(session)
        let route = session.Route!!
        AnswerWithError(route)
        let owner = switch change {
            case "remove": nil
            case "takeover": peer.ExternalToolOwnerId
            default: connection.ExternalToolOwnerId
        }
        let model = ExternalOverrideModel(owner, registeredAfterRequest: change == "late")
        let ready = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let release = ManualResetEventSlim(false)
        route.TurnDriver.BeforeFinishAttemptForTest = outcome -> {
            if outcome is AttemptOutcome.ToolCallsReady {
                ready.SetResult()
                Assert.True(release.Wait(watchdog))
            }
        }
        let finish Func[TurnAttemptContext, ModelAttemptResult, Task[ModelAttemptResult]] = (_, result) -> {
            if let response = result.Response {
                Assert.Empty(response.RunnableTools)
                Assert.IsType[AttemptOutcome.ContinuationAdded](result.Outcome)
            }
            return Task.FromResult(result)
        }
        let work = TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState(), FinishAttempt: finish)
        using let run = route.QueueAndTurn.Cancellation.BeginRun()
        let pending = Task.Run[RunResult](async () -> { return await route.TurnDriver.RunAsync(work, run) })
        try {
            await ready.Task.WaitAsync(watchdog)
            if change is ("remove" or "takeover") {
                let _ = await ExternalToolCall(connection, session, ExternalToolRpc.SetMethod, "{\"tools\":[]}")
            }
            if change == "takeover" {
                let _ = await ExternalToolCall(peer, session, ExternalToolRpc.SetMethod, "{\"tools\":[$definition]}")
            } else if change == "update" {
                let updated = definition.Replace("client override", "updated override")
                let _ = await ExternalToolCall(connection, session, ExternalToolRpc.SetMethod, "{\"tools\":[$updated]}")
            } else if change == "late" {
                let _ = await ExternalToolCall(peer, session, ExternalToolRpc.SetMethod,
                    "{\"tools\":[{\"name\":\"lookup\",\"description\":\"late registration\"}]}")
            }
        } finally { release.Set() }
        let completed = await pending.WaitAsync(watchdog)
        Assert.IsType[RunResult.Completed](completed)
        let record = Assert.Single(route.Events.Read(nil, 100).Where(item -> item.Type == "tool.execution_complete"))
        let data = record.Snapshot().Data
        Assert.False(data.GetProperty("success").GetBoolean())
        Assert.Equal(message, data.GetProperty("error").GetProperty("message").GetString())
    }

    @Fact
    public async func ProductionToolPhaseRefreshesAnExplicitMidTurnExternalReplacementOnce() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(),
            toolPhase: Galaxy.Runtime.RuntimeTurnToolPhaseFactory())
        using let connection = engine.OpenConnection(authenticated: true)
        let provider = providerOptions.GetProperty("provider").GetRawText()
        let definition = "{\"name\":\"view\",\"description\":\"client override\",\"overridesBuiltInTool\":true}"
        let _ = await CreateAsync(connection, "{\"sessionId\":\"phase-refresh\",\"availableTools\":[\"builtin:view\",\"custom:*\"]," +
            "\"model\":\"gpt-4o\",\"provider\":$provider,\"tools\":[$definition]}")
        let session = engine.FindSession("phase-refresh")!!
        let route = session.Route!!
        let first = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let release = ManualResetEventSlim(false)
        route.TurnDriver.BeforeFinishAttemptForTest = outcome -> {
            if outcome is AttemptOutcome.ToolCallsReady {
                first.SetResult()
                Assert.True(release.Wait(watchdog))
            }
        }
        let model = ExternalOverrideModel(connection.ExternalToolOwnerId, registeredAfterRequest: true)
        let finish Func[TurnAttemptContext, ModelAttemptResult, Task[ModelAttemptResult]] = (_, result) -> Task.FromResult(result)
        let work = TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState(), FinishAttempt: finish)
        using let run = route.QueueAndTurn.Cancellation.BeginRun()
        let pending = Task.Run(() -> route.TurnDriver.RunAsync(work, run))
        try {
            await first.Task.WaitAsync(watchdog)
            let _ = await ExternalToolCall(connection, session, ExternalToolRpc.SetMethod,
                "{\"tools\":[$definition,{\"name\":\"lookup\",\"description\":\"added during call\"}]}")
        } finally { release.Set() }
        Assert.IsType[RunResult.Completed](await pending.WaitAsync(watchdog))
        let invalidation = Assert.Single(route.Events.TailEphemeral().Where(item -> item.Type == "session.tools_updated"))
        Assert.Equal("gpt-4o", invalidation.Snapshot().Data.GetProperty("model").GetString())
        let result = Assert.Single(route.Events.Read(nil, 100).Where(item -> item.Type == "tool.execution_complete"))
        Assert.Contains("does not exist", result.Snapshot().Data.GetProperty("error").GetProperty("message").GetString()!!)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func StaleModelRequestCannotAcknowledgeReplacementOrReportRepairOfRemovedTool(warmRequest bool) Task {
        let host = IntentDispatchHost()
        var dispatches = 0
        host.Dispatch = (_, _) -> {
            dispatches++
            return "unexpected dispatch"
        }
        await using let engine = OpenTestEngine(host, toolPhase: Galaxy.Runtime.RuntimeTurnToolPhaseFactory())
        using let connection = engine.OpenConnection(authenticated: true)
        let modelId = "claude-sonnet-4-5"
        let session = await OpenAnthropicToolFixtureAsync(engine, connection)
        let route = session.Route!!
        Assert.True(session.FeatureFlags.IsEnabled("TOOL_CALL_REPAIR"))
        let stale = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let release = ManualResetEventSlim(false)
        let offered = List[string]()
        let warmUploads = if warmRequest { 1 } else { 0 }
        let hooks = ModelRequestHooks(Guard: (_ JsonElement, _ int32) -> {
            if offered.Count == warmUploads && stale.TrySetResult() { Assert.True(release.Wait(watchdog)) }
        }, Dispatch: (_ TurnAttemptContext, attempt ProviderAttempt, _ CancellationToken) -> {
            offered.Add(Assert.Single(attempt.ProjectedTools.EnumerateArray()).GetProperty("name").GetString()!!)
            return AnthropicFixtureResponse(attempt, if offered.Count == warmUploads + 1 { "array-as-string.sse" } else { "text.sse" })
        })
        let work = TurnRunWork(ScriptedModelClient.Config(), AnthropicFixtureModel(engine, session, hooks), ContinuationState())
        var prior = 0L
        if warmRequest {
            using let warm = route.QueueAndTurn.Cancellation.BeginRun()
            Assert.IsType[RunResult.Completed](await route.TurnDriver.RunAsync(work, warm).WaitAsync(watchdog))
            prior = Assert.Single(route.Events.TailEphemeral().Where(item -> item.Type == "session.tools_updated")).Ordinal
        }
        using let run = route.QueueAndTurn.Cancellation.BeginRun()
        let pending = Task.Run(() -> route.TurnDriver.RunAsync(work, run))
        try {
            await stale.Task.WaitAsync(watchdog)
            let _ = await ExternalToolCall(connection, session, ExternalToolRpc.SetMethod,
                "{\"tools\":[{\"name\":\"lookup\",\"description\":\"replacement\"}]}")
        } finally { release.Set() }
        Assert.IsType[RunResult.Completed](await pending.WaitAsync(watchdog))
        Assert.Equal[string](if warmRequest { []string{"fixture", "fixture", "lookup"} } else { []string{"fixture", "lookup"} }, offered)
        let update = Assert.Single(route.Events.TailEphemeral().Where(item -> item.Type == "session.tools_updated" && item.Ordinal > prior))
        Assert.Equal(modelId, update.Snapshot().Data.GetProperty("model").GetString())
        Assert.Equal(0, dispatches)
        let result = Assert.Single(route.Events.Read(nil, 100).Where(item -> item.Type == "tool.execution_complete")).Snapshot().Data
        Assert.False(result.GetProperty("success").GetBoolean())
        Assert.Equal("failure", result.GetProperty("error").GetProperty("code").GetString())
        Assert.Equal("External tool 'fixture' is no longer available", result.GetProperty("error").GetProperty("message").GetString())
        Assert.False(result.TryGetProperty("result", out _))
    }

    @Fact
    public async func RegisteredToolWithoutHandlerDoesNotReportAnArgumentRepair() Task {
        let host = IntentDispatchHost()
        host.Dispatch = (claim ExternalToolClaim, _ ToolCall) -> "External tool '${claim.Tool.Name}' has no available handler."
        host.Dispatched = false
        await using let engine = OpenTestEngine(host, toolPhase: Galaxy.Runtime.RuntimeTurnToolPhaseFactory())
        using let connection = engine.OpenConnection(authenticated: true)
        let session = await OpenAnthropicToolFixtureAsync(engine, connection)
        let route = session.Route!!
        var requests = 0
        let model = AnthropicFixtureModel(engine, session, ModelRequestHooks(Dispatch:
            (_ TurnAttemptContext, attempt ProviderAttempt, _ CancellationToken) ->
                AnthropicFixtureResponse(attempt, if requests++ == 0 { "array-as-string.sse" } else { "text.sse" })))
        using let run = route.QueueAndTurn.Cancellation.BeginRun()
        let work = TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState())
        Assert.IsType[RunResult.Completed](await route.TurnDriver.RunAsync(work, run).WaitAsync(watchdog))
        Assert.Equal(2, requests)
        let receipt = Assert.Single(route.Events.Read(nil, 100), item -> item.Type == "tool.execution_complete").Snapshot().Data
        Assert.False(receipt.GetProperty("success").GetBoolean())
        Assert.False(receipt.TryGetProperty("result", out _))
        let error = receipt.GetProperty("error")
        Assert.Equal("failure", error.GetProperty("code").GetString())
        Assert.Equal("External tool 'fixture' has no available handler.", error.GetProperty("message").GetString())
    }

    @Fact
    public async func ToolPhaseKeepsLiveMcpDiscoveryBeforeUploadAndAfterToolResults() Task {
        let discovery = DiscoverableMcpTools()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(RuntimeCore.CreateStandaloneHostProtocolEngine(),
            tools: discovery, toolPhase: Galaxy.Runtime.RuntimeTurnToolPhaseFactory()))
        await using let engine = process.OpenEngine(LaunchConfiguration())
        using let connection = engine.OpenConnection(authenticated: true)
        let session = await OpenAnthropicToolFixtureAsync(engine, connection, "\"custom:*\",\"mcp:server/scan\"")
        let route = session.Route!!
        AnswerWithError(route)
        var discoveries = 0
        discovery.Discovering = id -> {
            Assert.Equal(session.PublicId, id)
            if ++discoveries == 2 { discovery.Discover() }
        }
        let uploads = List[IReadOnlyList[string]]()
        var firstUploadDiscoveries = 0
        let model = AnthropicFixtureModel(engine, session, ModelRequestHooks(Dispatch:
            (_ TurnAttemptContext, attempt ProviderAttempt, _ CancellationToken) -> {
                uploads.Add(attempt.ProjectedTools.EnumerateArray().Select(tool -> tool.GetProperty("name").GetString()!!)
                    .OrderBy(name -> name, StringComparer.Ordinal).ToArray())
                if uploads.Count == 1 {
                    firstUploadDiscoveries = discoveries
                    discovery.RemoveAll()
                }
                return AnthropicFixtureResponse(attempt, if uploads.Count == 1 { "array-as-string.sse" } else { "text.sse" })
            }))
        using let run = route.QueueAndTurn.Cancellation.BeginRun()
        let work = TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState(),
            FinishAttempt: (_ TurnAttemptContext, result ModelAttemptResult) -> {
                if result.Outcome is AttemptOutcome.ToolCallsReady { Assert.True(discoveries > firstUploadDiscoveries) }
                return Task.FromResult(result)
            })
        Assert.IsType[RunResult.Completed](await route.TurnDriver.RunAsync(work, run).WaitAsync(watchdog))
        Assert.Equal(2, uploads.Count)
        Assert.Equal[string]([]string{"alias_match", "fixture"}, uploads[0])
        Assert.Equal[string]([]string{"fixture"}, uploads[1])
        Assert.Single(route.Events.Read(nil, 100), item -> item.Type == "tool.execution_complete")
    }

    private async func OpenAnthropicToolFixtureAsync(engine EngineScope, connection ConnectionScope,
                                                    available string = "\"custom:*\"") Task[SessionScope] {
        let provider = "{\"type\":\"anthropic\",\"baseUrl\":\"https://provider.invalid\",\"apiKey\":\"test-only\"}"
        let definition = "{\"name\":\"fixture\",\"description\":\"client fixture\",\"parameters\":" +
            "{\"type\":\"object\",\"properties\":{\"items\":{\"type\":\"array\"}}}}"
        let _ = await CreateAsync(connection, "{\"sessionId\":\"anthropic-fixture\",\"availableTools\":[$available]," +
            "\"model\":\"claude-sonnet-4-5\",\"provider\":$provider,\"tools\":[$definition]," +
            "\"featureFlags\":{\"TOOL_CALL_REPAIR\":true}}")
        let session = engine.FindSession("anthropic-fixture")!!
        let _ = await session.Route!!.Events.EmitAsync(session.PublicId, EventEmission("user.message",
            JsonElement.Parse("{\"content\":\"Run the fixture\"}")), CancellationToken.None)
        return session
    }

    private func AnthropicFixtureModel(engine EngineScope, session SessionScope, hooks ModelRequestHooks) ProviderModelClient ->
        ProviderModelClient((context TurnAttemptContext) -> engine.Fetch.CreateProviderTurn(session.Providers, session.ModelSelection,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()), context.FlagSnapshot),
            _ -> JsonElement.Parse("{\"max_tokens\":2048}"), hooks: hooks)

    private func AnthropicFixtureResponse(attempt ProviderAttempt, fixture string) Task[ProviderHttpResponse] {
        let stream = File.OpenRead(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", fixture))
        return Task.FromResult(ProviderHttpResponse.FromWire(attempt.Url, HttpStatusCode.OK,
            []FetchHeader{FetchHeader("Content-Type", "text/event-stream")}, stream))
    }

    @Theory
    @InlineData("report_intent", "{\"intent\":\"Reading files\"}", "Reading files")
    @InlineData("report_intent", "{\"intent\":\"\"}", "")
    @InlineData("report_intent", "{\"intent\":123}", nil)
    @InlineData("other_tool", "{\"intent\":\"Reading files\"}", nil)
    public async func RegisteredExternalIntentIsEphemeralAndPrecedesDispatch(tool string, arguments string, expected string?) Task {
        let host = IntentDispatchHost()
        await using let engine = OpenTestEngine(host)
        using let connection = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(connection, "{\"sessionId\":\"intent-test\",\"availableTools\":[\"custom:*\"]," +
            "\"tools\":[{\"name\":\"$tool\",\"description\":\"client fixture\"}]}")
        let route = engine.FindSession("intent-test")!!.Route!!
        var dispatches = 0
        host.Dispatch = (claim, call) -> {
            AssertIntentEvents(route, expected)
            dispatches++
            Assert.Same(connection, claim.Owner)
            Assert.Equal(tool, claim.Tool.Name)
            Assert.Equal("intent-call", call.Id)
            Assert.Equal(arguments, Assert.IsType[FunctionInput](call.Input).Arguments)
            return "fixture dispatch reached"
        }
        let model = IntentReportModel(tool, arguments)
        let work = TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState())
        using let run = route.QueueAndTurn.Cancellation.BeginRun()
        let completed = await route.TurnDriver.RunAsync(work, run).WaitAsync(watchdog)
        Assert.IsType[RunResult.Completed](completed)
        Assert.Equal(1, dispatches)
        let durable = route.Events.Read(nil, 100)
        let completion = Assert.Single(durable.Where(item -> item.Type == "tool.execution_complete"))
        Assert.Equal("fixture dispatch reached", completion.Snapshot().Data.GetProperty("error").GetProperty("message").GetString())
        AssertIntentEvents(route, expected)
    }

    private func AssertIntentEvents(route LiveSession, expected string?) {
        Assert.DoesNotContain(route.Events.Read(nil, 100), item -> item.Type == "assistant.intent")
        let intents = route.Events.TailEphemeral().Where(item -> item.Type == "assistant.intent")
        if expected == nil { Assert.Empty(intents) }
        else {
            let envelope = Assert.Single(intents).Snapshot()
            Assert.True(envelope.Ephemeral)
            Assert.Equal(expected, envelope.Data.GetProperty("intent").GetString())
        }
    }

    private sealed class IntentDispatchHost : SessionHost, IHostProtocolEngine {
        internal var Dispatch Func[ExternalToolClaim, ToolCall, string]?
        internal var Dispatched bool = true
        public prop FeatureId string -> "intent-dispatch-test"
        public func CreateSessionHost() SessionHost -> this
        internal override func CreateSession(connection ConnectionScope, settings SessionCreatePlan,
                                             operation SessionConstructionOperation, token CancellationToken) SessionScope ->
            SessionCreate.Construct(connection, settings, operation, token)
        internal override func DispatchExternalToolAtCallStart(claim ExternalToolClaim, call ToolCall) ExternalToolStartResult? ->
            ExternalToolStartResult(Dispatch!!.Invoke(claim, call), Dispatched)
    }

    private sealed class IntentReportModel(tool string, arguments string) : IModelClient {
        private var sent bool

        public func AttemptAsync(context TurnAttemptContext, _ Func[StreamingChunk, ValueTask],
                                 token CancellationToken) Task[ModelAttemptResult] {
            token.ThrowIfCancellationRequested()
            if sent { return Task.FromResult(ModelAttemptResult(AttemptOutcome.ResponseEmitted(nil), context.Continuation)) }
            sent = true
            let call = ToolCall("intent-call", FunctionInput(tool, arguments))
            let calls = []ToolCall{call}
            let choice = CompletionChoice(0, CanonicalMessage(MessageRole.Assistant, NullContent(), ToolCalls: calls), "tool_calls")
            let response = ModelCompletionResult(CanonicalCompletion("call", "fixture", 0L, []CompletionChoice{choice}, nil,
                ProviderReportedUsage()), []EventEmission{}, calls, []CanonicalMessage{})
            return Task.FromResult(ModelAttemptResult(AttemptOutcome.ToolCallsReady(nil, ImmutableArray.Create(call.Id), 0),
                context.Continuation, Response: response))
        }
    }

    private sealed class ExternalOverrideModel(nextOwner string?, registeredAfterRequest bool) : IModelClient {
        private var requests int32

        public func AttemptAsync(context TurnAttemptContext, _ Func[StreamingChunk, ValueTask],
                                       token CancellationToken) Task[ModelAttemptResult] {
            token.ThrowIfCancellationRequested()
            let prompt = context.PreparedPrompt!!
            let tools = prompt.Tools.GetValueOrDefault().EnumerateArray()
            let offered = Assert.Single(tools.Where(tool ->
                tool.GetProperty("function").GetProperty("name").GetString() == "view")).GetProperty("function")
            if requests != 0 {
                Assert.Equal(nextOwner, Assert.Single(prompt.Surface!!.Tools.Where(tool -> tool.Name == "view")).ExternalOwnerId)
                Assert.Equal(registeredAfterRequest, prompt.Surface!!.Tools.Any(tool -> tool.Name == "lookup"))
                return Task.FromResult(ModelAttemptResult(AttemptOutcome.ResponseEmitted(nil), context.Continuation))
            }
            requests++
            Assert.Equal("client override", offered.GetProperty("description").GetString())
            let call = ToolCall("removed", FunctionInput(if registeredAfterRequest { "lookup" } else { "view" }, "{}"))
            let calls = []ToolCall{call}
            let choice = CompletionChoice(0, CanonicalMessage(MessageRole.Assistant, NullContent(), ToolCalls: calls), "tool_calls")
            let completion = CanonicalCompletion("call", "fixture", 0L, []CompletionChoice{choice}, nil, ProviderReportedUsage())
            let buffered = AnthropicStreamResult(default(JsonElement), completion,
                []CheckedToolCall{CheckedToolCall(ToolArgumentStatus.Ready, call)}, calls, []CanonicalMessage{},
                []AnthropicToolMetadata{AnthropicToolMetadata(call.Input.Name, nil, false)})
            return Task.FromResult(ProviderModelClient.CompleteResponse(buffered, context, context.CallId!!))
        }
    }

    @Fact
    public async func NextModelRequestPairsExternalFailureWithItsDuplicateCallOccurrence() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(connection, "{\"sessionId\":\"duplicate-calls\",\"availableTools\":[\"builtin:view\",\"custom:*\"]," +
            "\"tools\":[{\"name\":\"lookup\",\"description\":\"external\"}]}")
        let route = engine.FindSession("duplicate-calls")!!.Route!!
        AnswerWithError(route)
        let finish Func[TurnAttemptContext, ModelAttemptResult, Task[ModelAttemptResult]] = (_, result) -> {
            if let response = result.Response {
                Assert.Equal("view", Assert.Single(response.RunnableTools).Input.Name)
            }
            return Task.FromResult(result)
        }
        let model = DuplicateExternalCallModel()
        let work = TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState(), FinishAttempt: finish)
        using let run = route.QueueAndTurn.Cancellation.BeginRun()
        Assert.IsType[RunResult.Completed](await route.TurnDriver.RunAsync(work, run).WaitAsync(watchdog))
        Assert.Equal(2, model.Requests)
    }

    private func AnswerWithError(route LiveSession) {
        route.PendingRequests.ExternalToolRequestedForTest = id -> {
            let _ = route.PendingRequests.Store.TryAnswer(ExternalToolPendingRequest.Kind.AnswerMethod, id,
                JsonElement.Parse("{\"error\":\"boom\"}"))
        }
    }

    private sealed class DuplicateExternalCallModel : IModelClient {
        internal var Requests int32

        public func AttemptAsync(context TurnAttemptContext, _ Func[StreamingChunk, ValueTask],
                                 token CancellationToken) Task[ModelAttemptResult] {
            token.ThrowIfCancellationRequested()
            Requests++
            if Requests == 2 {
                let buffer = ArrayBufferWriter[uint8]()
                using let writer = Utf8JsonWriter(buffer)
                context.Conversation!!.WriteModelMessages(writer)
                writer.Flush()
                let tools = JsonElement.Parse(buffer.WrittenSpan).EnumerateArray()
                    .Where(item -> item.GetProperty("role").GetString() == "tool").ToArray()
                Assert.Equal(2, tools.Length)
                Assert.Equal(InterfaceStrings.Format(StringKeys.S18_019), tools[0].GetProperty("content").GetString())
                Assert.Equal("Tool execution failed", tools[1].GetProperty("content").GetString())
                return Task.FromResult(ModelAttemptResult(AttemptOutcome.ResponseEmitted(nil), context.Continuation))
            }
            let view = ToolCall("same-id", FunctionInput("view", "{}"))
            let lookup = ToolCall("same-id", FunctionInput("lookup", "{}"))
            let calls = []ToolCall{view, lookup}
            let choice = CompletionChoice(0, CanonicalMessage(MessageRole.Assistant, NullContent(), ToolCalls: calls), "tool_calls")
            let completion = CanonicalCompletion("response", "fixture", 0L, []CompletionChoice{choice}, nil, ProviderReportedUsage())
            let buffered = AnthropicStreamResult(default(JsonElement), completion,
                []CheckedToolCall{CheckedToolCall(ToolArgumentStatus.Ready, view), CheckedToolCall(ToolArgumentStatus.Ready, lookup)},
                calls, []CanonicalMessage{}, []AnthropicToolMetadata{
                    AnthropicToolMetadata("view", nil, false), AnthropicToolMetadata("lookup", nil, false)
                })
            return Task.FromResult(ProviderModelClient.CompleteResponse(buffered, context, context.CallId!!))
        }
    }

    private async func ExternalToolCall(connection ConnectionScope, session SessionScope?, method string, args string) Task[JsonElement] {
        let result = Assert.IsType[NativeResult](connection.Dispatch(method, JsonElement.Parse(args), session, CancellationToken.None))
        return await result.Response.WaitAsync(watchdog)
    }

    @Fact
    public async func ReportsUnknownToolEntryOnceAsEphemeralConfiguration() Task {
        let unknown = InterfaceStrings.Format("SX-025", 1,
            []StringSlot{StringSlot("list", "tool allowlist"), StringSlot("entry", "no_such_tool")})
        Assert.Equal("Unknown tool name in the tool allowlist: \"no_such_tool\"", unknown)
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        let name = "tool-diagnostics"
        let options = "{\"sessionId\":\"$name\",\"availableTools\":[\"builtin:*\",\"no_such_tool\",\"no_such_tool\"]," +
            "\"excludedTools\":[\"builtin:view\"]}"
        let frames = Channel.CreateUnbounded[JsonElement]()
        let output = connection.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(frames, configuration: true), UnexpectedWriterFailure)
        let json = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session.create\",\"params\":$options}"
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(json))))
        await engine.Requests.Start(connection, request, output).Completion.WaitAsync(watchdog)
        let reply = await ReadCreateFrameAsync(frames)
        Assert.True(reply.TryGetProperty("result", out _), reply.GetRawText())
        Assert.Equal(name, AssertCreateReply(reply).GetProperty("sessionId").GetString())
        AssertSessionEvent(await ReadCreateFrameAsync(frames), name, "session.start")
        for expected in []string{"Disabled tools: view", "Unknown tool name in the tool allowlist: \"no_such_tool\""} {
            let frame = await ReadCreateFrameAsync(frames)
            AssertSessionEvent(frame, name, "session.info")
            let info = frame.GetProperty("params").GetProperty("event")
            Assert.True(info.GetProperty("ephemeral").GetBoolean())
            let data = info.GetProperty("data")
            Assert.Equal("configuration", data.GetProperty("infoType").GetString())
            Assert.Equal(expected, data.GetProperty("message").GetString())
        }
        let _ = await CreateAsync(connection, options)
        await AssertCreateBoundaryAsync(output, frames)
        let events = engine.FindSession(name)!!.Route!!.Events
        Assert.Equal(2, events.TailEphemeral().Count(record -> record.Type == "session.info"))
        Assert.DoesNotContain(events.Read(nil, 100), record -> record.Type == "session.info")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func CreateDoesNotReportOfflineRemovalsOutsideAnEmptyPolicy(offline bool) Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        let knobs = EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]()), TimeProvider.System)
        await using let engine = process.OpenEngine(LaunchConfiguration(offline: offline), knobs: knobs)
        using let connection = engine.OpenConnection(authenticated: true)
        let result = await CreateAsync(connection,
            "{\"sessionId\":\"builtin-offline\",\"availableTools\":[],\"requestedTools\":[\"web_fetch\",\"view\"],\"infiniteSessions\":false}")
        let config = result.GetProperty("sessionConfiguration")
        Assert.Empty(config.GetProperty("activeTools").EnumerateArray())
        Assert.Equal(offline, config.TryGetProperty("offline", out let offlineConfig))
        if offline {
            Assert.Empty(offlineConfig.GetProperty("removedTools").EnumerateArray())
        }
        let catalog = engine.FindSession("builtin-offline")!!.Route!!.Tools.Builtins!!
        let descriptor = Assert.Single(catalog.Definitions.EnumerateArray()).GetProperty("function")
        Assert.Equal("view", descriptor.GetProperty("name").GetString())
    }

    @Theory
    @InlineData("web_fetch", nil, "[\"web_fetch\"]")
    @InlineData("builtin:web_fetch", nil, "[\"web_fetch\"]")
    @InlineData("builtin:*", "web_fetch", "[]")
    @InlineData("builtin:*", "builtin:*", "[]")
    @InlineData("builtin:*", "custom:web_fetch", "[\"web_fetch\"]")
    @InlineData("custom:*", nil, "[]")
    public async func OfflineReportUsesEffectivePolicyWithoutToolHandlers(available string, excluded string?, expected string) Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        let knobs = EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]()), TimeProvider.System)
        await using let engine = process.OpenEngine(LaunchConfiguration(offline: true), knobs: knobs)
        using let connection = engine.OpenConnection(authenticated: true)
        let deny = if excluded == nil { "[]" } else { "[\"$excluded\"]" }
        let result = await CreateAsync(connection,
            "{\"sessionId\":\"builtin-offline\",\"availableTools\":[\"$available\"],\"excludedTools\":$deny,\"infiniteSessions\":false}")
        let config = result.GetProperty("sessionConfiguration")
        Assert.Equal(expected, config.GetProperty("offline").GetProperty("removedTools").GetRawText())
    }

    @Fact
    public async func EmptyCreateIdMintsUuidV4AndReportsElicitation() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        let result = await CreateAsync(connection, "{\"sessionId\":\"\",\"availableTools\":[],\"requestElicitation\":true}")
        let id = Assert.IsType[string](result.GetProperty("sessionId").GetString())
        Assert.Matches("^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$", id)
        Assert.NotNull(engine.FindSession(id))
        let capabilities = result.GetProperty("sessionConfiguration").GetProperty("sessionCapabilities")
        Assert.Equal("[\"ask-user\",\"elicitation\"]", capabilities.GetRawText())
        Assert.True(result.GetProperty("capabilities").GetProperty("ui").GetProperty("elicitation").GetBoolean())
        Assert.Contains("requestElicitation", connection.FindOwningAttachment(engine.FindSession(id)!!)!!.CallbackFlags)
    }

    @Fact
    public async func CreateRetryCodesReplaceEngineSettings() Task {
        using let directory = TestTempDirectory("create-retry-settings")
        File.WriteAllText(directory.ChildPath(PersistenceLayout.UserSettings),
            "{\"service\":{\"agent\":{\"retryPolicy\":{\"errorCodesToRetry\":[418]}}}}")
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), configSources: []string{directory.Path})
        using let connection = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(connection, "{\"sessionId\":\"settings\",\"availableTools\":[]}")
        let _ = await CreateAsync(connection, "{\"sessionId\":\"ranges\",\"availableTools\":[],\"errorCodesToRetry\":[418,[500,599]]}")
        let _ = await CreateAsync(connection, "{\"sessionId\":\"empty-list\",\"availableTools\":[],\"errorCodesToRetry\":[]}")
        Assert.True(engine.FindSession("settings")!!.TurnLoop.AllowsExtraStatus(418))
        let ranges = engine.FindSession("ranges")!!.TurnLoop
        for status in []int32{418, 500, 599} { Assert.True(ranges.AllowsExtraStatus(status)) }
        Assert.False(ranges.AllowsExtraStatus(499))
        Assert.Empty(engine.FindSession("empty-list")!!.TurnLoop.ErrorCodesToRetry)
    }

    @Fact
    public async func SupervisedConnectionCanCreateItsOwnSession() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true, transport: ConnectionTransport.InProcess,
            supervisedHost: true)
        let descriptor = await CreateAsync(connection, "{\"sessionId\":\"supervised-create\",\"availableTools\":[]}")
        Assert.Equal("supervised-create", descriptor.GetProperty("sessionId").GetString())
        let live = engine.FindSession("supervised-create")!!
        Assert.True(connection.HasOwningAttachment(live))
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    public async func CreateRequiresExplicitModelBeforeConstructionOrAdoption(adopt bool, emptyModel bool) Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let owner = engine.OpenConnection(authenticated: true)
        using let requester = engine.OpenConnection(authenticated: true)
        let name = "provider-create"
        let options = "{\"sessionId\":\"$name\",\"availableTools\":[]," +
            "\"provider\":{\"modelId\":\"gpt-4o\",\"baseUrl\":\"https://provider.invalid/v1\"}"
        if adopt { let _ = await CreateAsync(owner, options + ",\"model\":\"gpt-4o\"}") }
        let existing = engine.FindSession(name)
        let model = if emptyModel { ",\"model\":\"\"" } else { "" }

        let failure = await Assert.ThrowsAsync[StructuredRequestException](() -> CreateAsync(requester, options + model + "}"))
        Assert.Equal(-32602, failure.Error.Code)
        Assert.Equal("Providers require an explicit model.", failure.Error.Message)
        Assert.Same(existing, engine.FindSession(name))
        if existing != nil {
            lock engine.SessionGate { Assert.Same(owner, Assert.Single(existing.Attachments.Snapshot())) }
        }
    }

    @Fact
    public async func CreateRefusesFolderTrustOnLiveIdBeforeCheckingProviderModel() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let owner = engine.OpenConnection(authenticated: true)
        using let requester = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(owner, "{\"sessionId\":\"provider-create\",\"availableTools\":[]}")
        let live = engine.FindSession("provider-create")!!
        let options = JsonSerializer.SerializeToElement(Dictionary[string, object]{
            ["sessionId"] = "provider-create", ["availableTools"] = Array.Empty[string](),
            ["workingDirectory"] = System.IO.Path.GetFullPath("provider-create"), ["trustWorkingDirectory"] = true,
            ["provider"] = Dictionary[string, string]{["modelId"] = "gpt-4o"}
        })

        let failure = await Assert.ThrowsAsync[StructuredRequestException](() -> CreateAsync(requester, options.GetRawText()))
        Assert.Equal(-32602, failure.Error.Code)
        Assert.Equal("trustWorkingDirectory cannot be set on an already-live session.", failure.Error.Message)
        lock engine.SessionGate { Assert.Same(owner, Assert.Single(live.Attachments.Snapshot())) }
    }

    @Fact
    public async func CreateValidatesProviderOptionsBeforeAdoptingLiveId() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let owner = engine.OpenConnection(authenticated: true)
        using let requester = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(owner, "{\"sessionId\":\"provider-adoption\",\"availableTools\":[]}")
        let live = engine.FindSession("provider-adoption")!!
        let providers = live.Route!!.Model.Providers
        let request = JsonRpcClassifier.Classify(Encoding.UTF8.GetBytes(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session.create\",\"params\":{\"sessionId\":\"provider-adoption\",\"availableTools\":[],\"model\":\"gpt-4o\",\"provider\":{\"baseUrl\":42}}}\n"))
        let replies = Channel.CreateUnbounded[JsonElement]()
        let output = requester.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(replies), UnexpectedWriterFailure)
        let rejected = engine.Requests.Start(requester, Assert.IsType[Request](request), output)
        await rejected.Completion.WaitAsync(watchdog)
        let error = (await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)).GetProperty("error")
        Assert.Equal(-32602, error.GetProperty("code").GetInt32())
        Assert.Equal("provider contains a value of the wrong shape.", error.GetProperty("message").GetString())
        Assert.False(requester.HasOwningAttachment(live))
        let _ = await CreateAsync(requester,
            "{\"sessionId\":\"provider-adoption\",\"availableTools\":[],\"model\":\"gpt-4o\",\"provider\":{\"type\":\"openai\",\"baseUrl\":\"https://provider.invalid/v1\",\"wireApi\":\"completions\",\"apiKey\":\"test-only\"}}")
        Assert.True(requester.HasOwningAttachment(live))
        Assert.Same(providers, live.Route!!.Model.Providers)
    }

    @Theory
    @InlineData("session.create", false, "", false, -32602, "Providers require an explicit model.")
    @InlineData("session.create", false, ",\"model\":\"\"", false, -32602, "Providers require an explicit model.")
    @InlineData("session.create", false, ",\"model\":\"gpt-4o\",\"providers\":[]", false, -32602, "provider cannot be combined with providers or models.")
    @InlineData("session.create", false, ",\"model\":\"gpt-4o\",\"models\":null", true, -32602, "provider cannot be combined with providers or models.")
    @InlineData("session.create", false, ",\"model\":\"gpt-4o\",\"models\":[]", false, -32020, "models")
    @InlineData("session.create", true, ",\"model\":\"gpt-4o\",\"providers\":[]", false, -32602, "provider cannot be combined with providers or models.")
    @InlineData("session.create", true, ",\"model\":\"gpt-4o\",\"models\":[]", true, -32602, "provider cannot be combined with providers or models.")
    @InlineData("session.resume", false, "", false, -32602, "Providers require an explicit model.")
    @InlineData("session.resume", true, "", false, -32602, "Providers require an explicit model.")
    @InlineData("session.resume", true, ",\"model\":\" \"", false, -32602, "Providers require an explicit model.")
    @InlineData("session.resume", true, ",\"model\":\"gpt-4o\",\"providers\":[]", false, -32602, "provider cannot be combined with providers or models.")
    @InlineData("session.resume", true, ",\"model\":\"gpt-4o\",\"models\":null", true, -32602, "provider cannot be combined with providers or models.")
    @InlineData("session.resume", true, ",\"model\":\"gpt-4o\",\"models\":[]", false, -32020, "models")
    public async func ProviderAdmissionErrorsOverSessionRoutesCreateOrRebindNoSession(method string, live bool, model string,
                                                                                    experimental bool, code int32, expected string) Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let owner = engine.OpenConnection(authenticated: true)
        using let requester = engine.OpenConnection(authenticated: true)
        requester.RecordClient(nil, false, experimental)
        let _ = await CreateAsync(owner, "{\"sessionId\":\"provider-owner\",\"availableTools\":[]}")
        let existing = engine.FindSession("provider-owner")!!
        let selection = existing.ModelSelection
        let providers = existing.Route!!.Model.Providers
        let events = existing.Route!!.Events.Read(nil, 100).Count()
        let id = if live { "provider-owner" } else { "provider-absent" }
        let parameters = "{\"sessionId\":\"$id\",\"availableTools\":[],\"provider\":{\"type\":\"openai\",\"modelId\":\"gpt-4o\"," +
            "\"baseUrl\":\"https://provider.invalid/v1\",\"wireApi\":\"completions\",\"apiKey\":\"test-only\"}$model}"
        let replies = Channel.CreateUnbounded[JsonElement]()
        let output = requester.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(replies), UnexpectedWriterFailure)
        let request = JsonRpcClassifier.Classify(Encoding.UTF8.GetBytes(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$method\",\"params\":$parameters}\n"))
        await engine.Requests.Start(requester, Assert.IsType[Request](request), output).Completion.WaitAsync(watchdog)

        let error = (await ReadCreateFrameAsync(replies)).GetProperty("error")
        Assert.Equal(code, error.GetProperty("code").GetInt32())
        if code == -32020 {
            // Named `models` is an experimental wire field; without opt-in, admission names it before the route runs.
            Assert.Equal(InterfaceStrings.Format("S02-013"), error.GetProperty("message").GetString())
            Assert.Equal(expected, error.GetProperty("data").GetProperty("field").GetString())
        } else { Assert.Equal(expected, error.GetProperty("message").GetString()) }
        Assert.Null(engine.FindSession("provider-absent"))
        let listed = (await SessionQueryAsync(requester, "session.list", "{}")).GetProperty("sessions").EnumerateArray()
        Assert.Equal("provider-owner", Assert.Single(listed).GetProperty("sessionId").GetString())
        Assert.False(requester.HasOwningAttachment(existing))
        lock engine.SessionGate { Assert.Same(owner, Assert.Single(existing.Attachments.Snapshot())) }
        Assert.Same(selection, existing.ModelSelection)
        Assert.Same(providers, existing.Route!!.Model.Providers)
        Assert.Equal(events, existing.Route!!.Events.Read(nil, 100).Count())
    }

    @Fact
    public async func CreateAdoptsLiveDescriptorWhenDiscoveryIsUnchanged() Task {
        let tools = CountedToolHandlers()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(
            RuntimeCore.CreateStandaloneHostProtocolEngine(), tools: tools))
        await using let engine = process.OpenEngine(LaunchConfiguration())
        using let first = engine.OpenConnection(authenticated: true)
        using let second = engine.OpenConnection(authenticated: true)
        let options = "{\"sessionId\":\"adopt-tool-surface\",\"availableTools\":[]}"
        let created = await CreateAsync(first, options)
        let adopted = await CreateAsync(second, options)
        Assert.Equal(created.GetRawText(), adopted.GetRawText())
        Assert.Equal(2, tools.Validations)
        Assert.Equal(2, tools.Builds)
    }

    private class CountedToolHandlers : IToolHandlers {
        public prop FeatureId string -> "fixture-tools"
        internal prop Validations int32 { get; private set; }
        internal prop Builds int32 { get; private set; }

        public func ValidateSessionTools(available IReadOnlyList[string], excluded IReadOnlyList[string], external JsonElement) {
            Validations++
        }

        public func BuildSessionToolSurface(sessionId string, available IReadOnlyList[string], excluded IReadOnlyList[string],
                                            external JsonElement) JsonElement {
            Builds++
            return JsonElement.Parse("[]")
        }
    }

    @Fact
    public async func CreateAdoptsLiveDescriptorAndRecordsOneRootStart() Task {
        let clock = ManualTimeProvider()
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), clock)
        using let first = engine.OpenConnection(authenticated: true)
        using let second = engine.OpenConnection(authenticated: true)
        let cwd = System.IO.Path.GetFullPath("create-test")
        let parameters = JsonSerializer.SerializeToElement(Dictionary[string, object]{
            ["sessionId"] = "create-test", ["availableTools"] = Array.Empty[string](),
            ["workingDirectory"] = cwd, ["model"] = "test-model", ["reasoningEffort"] = "high"
        })
        let descriptor = await CreateAsync(first, parameters.GetRawText())
        clock.Advance(TimeSpan.FromSeconds(1))
        let live = engine.FindSession("create-test")!!
        Assert.Equal(live.PublicId, live.NativeId)
        Assert.True(first.HasOwningAttachment(live))
        let events = live.Route!!.Events
        let _ = await events.EmitAsync(live.PublicId,
            EventEmission("session.info", JsonElement.Parse("{\"infoType\":\"notification\",\"message\":\"ready\"}")), CancellationToken.None)
        let adopted = await CreateAsync(second, "{\"sessionId\":\"create-test\",\"availableTools\":[]}")
        Assert.True(second.HasOwningAttachment(live))
        Assert.Equal(descriptor.GetRawText(), adopted.GetRawText())
        Assert.Empty(adopted.GetProperty("sessionConfiguration").GetProperty("availableTools").EnumerateArray())
        let trust = SessionPreparation.WithoutMember(parameters, "model").GetRawText()
        let trusted = trust.Substring(0, trust.Length - 1) + ",\"trustWorkingDirectory\":true}"
        let error = await Assert.ThrowsAsync[StructuredRequestException](() -> CreateAsync(second, trusted))
        Assert.Contains("trustWorkingDirectory", error.Error.Message)

        let history = events.Tail(3)
        Assert.Equal(2, history.Length)
        let start = history[0].Snapshot()
        Assert.Equal("session.start", start.Type)
        let wire = JsonSerializer.SerializeToElement(start, SessionEventsJsonContext.Default.SessionEventEnvelope)
        Assert.Equal(JsonValueKind.Null, wire.GetProperty("parentId").ValueKind)
        let data = start.Data
        Assert.Equal("galaxy", data.GetProperty("producer").GetString())
        Assert.Equal(1, data.GetProperty("version").GetInt32())
        Assert.False(String.IsNullOrEmpty(data.GetProperty("galaxyVersion").GetString()))
        Assert.Equal(live.Route!!.StartedAt, data.GetProperty("startTime").GetDateTimeOffset())
        Assert.Equal(engine.RuntimeInstanceId.ToString("D"), data.GetProperty("runtimeInstanceId").GetString())
        Assert.Equal(cwd, data.GetProperty("context").GetProperty("cwd").GetString())
        // Without a configured provider, model selection resolves to none even when the client names a model.
        Assert.False(data.TryGetProperty("selectedModel", out let _))
        Assert.Equal("high", data.GetProperty("reasoningEffort").GetString())
    }

    @Fact
    public async func DetachAndDestroyOfUnattachedSessionReturnDifferentResults() Task {
        await using let engine = OpenTestEngine()
        using let owner = engine.OpenConnection(authenticated: true)
        using let stranger = engine.OpenConnection(authenticated: true)
        using let session = engine.OpenSession(CancellationToken.None, owner: owner, publicId: "unattached")
        Assert.True(await CloseRpcAsync(stranger, "session.detach", session))
        Assert.False(await CloseRpcAsync(stranger, "session.destroy", session))
        Assert.Same(session, engine.FindSession(session.PublicId))
    }

    @Theory
    @InlineData("session.detach")
    @InlineData("session.destroy")
    public async func LastOwnerCloseDeliversShutdownBeforeUnroutingAndPreservesFiles(method string) Task {
        using let directory = TestTempDirectory("detach-state")
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), dataDirectory: directory.Path)
        using let first = engine.OpenConnection(authenticated: true)
        using let last = engine.OpenConnection(authenticated: true)
        let frames = Channel.CreateUnbounded[JsonElement]()
        let _ = last.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(frames), UnexpectedWriterFailure)
        let id = "detach-state"
        let body = "{\"sessionId\":\"$id\",\"availableTools\":[]}"
        let _ = await CreateAsync(first, body)
        let _ = await CreateAsync(last, body)
        let session = engine.FindSession(id)!!
        let route = session.Route!!
        let path = Path.Combine(session.LocalContext!!.StatePath, "retained.txt")
        let _ = Directory.CreateDirectory(session.LocalContext!!.StatePath)
        File.WriteAllText(path, "keep")
        let external = ExternalToolPendingRequest.Kind.Name
        let detachedCall = session.PendingRequests.Open(external, "first", JsonElement.Parse("{}"),
            hasDirectResponder: true, responder: PendingRequestResponder(first.ConnectionId))
        let remainingCall = session.PendingRequests.Open(external, "last", JsonElement.Parse("{}"),
            hasDirectResponder: true, responder: PendingRequestResponder(last.ConnectionId))

        Assert.True(await CloseRpcAsync(first, "session.detach", session))
        Assert.Same(session, engine.FindSession(id))
        Assert.False(first.HasOwningAttachment(session))
        Assert.True(last.HasOwningAttachment(session))
        Assert.NotNull((await detachedCall.Response.WaitAsync(watchdog)).CancellationReason)
        Assert.False(remainingCall.Response.IsCompleted)
        let _ = await route.Events.EmitAsync(id,
            EventEmission("assistant.usage", JsonElement.Parse("{\"model\":\"test-model\",\"duration\":12.5,\"inputTokens\":8}"),
                Ephemeral: true), CancellationToken.None)
        AssertSessionEvent(await ReadCreateFrameAsync(frames), id, "assistant.usage")
        let handingOff = CreateSignal()
        let release = CreateSignal()
        session.EventDelivery.BeforeHandoffForTest = _ -> Assert.True(engine.Routes.IsRegistered(route.Key))
        session.EventDelivery.BeforeSelectionForTest = () -> {
            handingOff.TrySetResult()
            release.Task.GetAwaiter().GetResult()
        }
        let pending = CloseRpcAsync(last, method, session)
        try {
            await handingOff.Task.WaitAsync(watchdog)
            Assert.False(pending.IsCompleted)
            Assert.False(await CloseRpcAsync(last, "session.detach", session))
        } finally { release.TrySetResult() }
        Assert.True(await pending)
        let terminal = await ReadCreateFrameAsync(frames)
        AssertSessionEvent(terminal, id, "session.shutdown")
        let data = terminal.GetProperty("params").GetProperty("event").GetProperty("data")
        Assert.Equal(12L, data.GetProperty("totalApiDurationMs").GetInt64())
        let metric = data.GetProperty("modelMetrics").GetProperty("test-model")
        Assert.Equal(8L, metric.GetProperty("usage").GetProperty("input").GetInt64())
        Assert.Equal(1L, metric.GetProperty("requests").GetProperty("count").GetInt64())
        Assert.NotNull((await remainingCall.Response.WaitAsync(watchdog)).CancellationReason)
        Assert.False(engine.Routes.IsRegistered(route.Key))
        Assert.Equal("keep", File.ReadAllText(path))
    }

    @Fact
    public async func DoubleDisposeSharesTheLadderAndCannotTouchASameIdSuccessor() Task {
        let host = DisposalStagesHost()
        await using let engine = OpenTestEngine(host)
        let previous = engine.OpenSession(CancellationToken.None, publicId: "reused")
        host.First = previous
        let first = previous.DisposeAsync().AsTask()
        try {
            await host.Entered.Task.WaitAsync(watchdog)
            let second = previous.DisposeAsync().AsTask()
            Assert.False(second.IsCompleted)
            let _ = Assert.Throws[InvalidOperationException](() ->
                engine.OpenSession(CancellationToken.None, publicId: previous.PublicId))
            host.Release.SetResult()
            await Task.WhenAll(first, second).WaitAsync(watchdog)
        } finally { host.Release.TrySetResult() }
        Assert.Equal(Enum.GetValues[SessionDisposalStage](), host.Stages.ToArray())
        await using let successor = engine.OpenSession(CancellationToken.None, publicId: previous.PublicId)
        await previous.DisposeAsync()
        await engine.Routes.CompleteDisposalAsync(previous.Route!!.Key)
        Assert.Same(successor, engine.FindSession(previous.PublicId))
        Assert.Same(successor.FeatureFlags, engine.SessionFlags.Find(previous.PublicId))
        Assert.Equal(Enum.GetValues[SessionDisposalStage](), host.Stages.ToArray())
    }

    private async func CloseRpcAsync(connection ConnectionScope, method string, session SessionScope) Task[bool] {
        let args = JsonElement.Parse("{\"sessionId\":\"${session.PublicId}\"}")
        let pending = connection.Dispatch(method, args, nil, CancellationToken.None)
        let result = await Assert.IsType[NativeResult](pending).Response.WaitAsync(watchdog)
        return result.GetProperty("success").GetBoolean()
    }

    private sealed class DisposalStagesHost : SessionHost, IHostProtocolEngine {
        internal let Entered TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Release TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Stages List[SessionDisposalStage] = List[SessionDisposalStage]()
        internal var First SessionScope?
        public prop FeatureId string -> "disposal-stages-test"
        public func CreateSessionHost() SessionHost -> this

        internal override func DisposeSessionStageAsync(session SessionScope, stage SessionDisposalStage) Task {
            if session != First { return Task.CompletedTask }
            Stages.Add(stage)
            if stage != SessionDisposalStage.Shells { return Task.CompletedTask }
            Entered.SetResult()
            return Release.Task
        }
    }

    @Fact
    public async func ResumeUsesContextTierAfterCreateDocumentIsDisposed() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        {
            using let request = JsonDocument.Parse(
                "{\"sessionId\":\"tier-test\",\"availableTools\":[],\"model\":\"test-model\",\"contextTier\":\"long_context\"}")
            let pending = connection.Dispatch("session.create", request.RootElement, nil, CancellationToken.None)
            let _ = await Assert.IsType[NativeResult](pending).Response.WaitAsync(watchdog)
        }
        let session = engine.FindSession("tier-test")!!
        let resume = JsonElement.Parse("{\"sessionId\":\"tier-test\",\"eventType\":\"session.resume\"," +
            "\"data\":{\"resumeTime\":\"2026-12-22T06:00:00Z\",\"eventCount\":1,\"contextTier\":\"default\"}}")
        let _ = await session.InvokeHostEffectAsync("emit_event", resume, CancellationToken.None).WaitAsync(watchdog)
        let recorded = Assert.Single(session.Route!!.Events.Tail(1)).Snapshot()
        Assert.Equal("session.resume", recorded.Type)
        Assert.Equal("long_context", recorded.Data.GetProperty("contextTier").GetString())
    }

    @Fact
    public async func LifecycleEventsDoNotRecordAnUnresolvedProviderIdFromCreate() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        let _ = await CreateAsync(connection, "{\"sessionId\":\"provider-events\",\"availableTools\":[],\"providerId\":\"ghost\"}")
        let session = engine.FindSession("provider-events")!!
        let events = session.Route!!.Events
        let start = Assert.Single(events.Tail(1)).Snapshot()
        Assert.Equal("session.start", start.Type)
        Assert.False(start.Data.TryGetProperty("providerId", out _))

        let resume = JsonElement.Parse("{\"sessionId\":\"provider-events\",\"eventType\":\"session.resume\"," +
            "\"data\":{\"resumeTime\":\"2026-12-22T06:00:00Z\",\"eventCount\":1}}")
        let _ = await session.InvokeHostEffectAsync("emit_event", resume, CancellationToken.None).WaitAsync(watchdog)
        let recorded = Assert.Single(events.Tail(1)).Snapshot()
        Assert.Equal("session.resume", recorded.Type)
        Assert.False(recorded.Data.TryGetProperty("providerId", out _))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func FailedCreateReleasesAliasedWriterBeforeJoiningRetirement(queueShutdown bool) Task {
        let host = GatedConstructionHost(true)
        await using let engine = OpenTestEngine(host)
        using let releaseOnExit = host
        let connection = engine.OpenDirectConnection()
        let body = "{\"sessionId\":\"create-test\",\"availableTools\":[]}"
        let pending = TestLiveness.RunDedicated[JsonElement](() -> CreateAsync(connection, body).GetAwaiter().GetResult())
        let staged = await host.Constructing.Task.WaitAsync(watchdog)
        let lifecycle = engine.Routes.Lifecycle
        let cleanupEntered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cleanupRelease = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let closeDecided = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let stop = CancellationTokenSource()
        let _ = staged.Tasks.Spawn(async (token) -> {
            let closing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            using let registration = token.Register(() -> closing.TrySetResult())
            started.SetResult()
            await closing.Task
            if queueShutdown { await closeDecided.Task }
            let _ = await lifecycle.RunSessionAsync[bool]("create-test", false, false, _ -> {
                cleanupEntered.SetResult()
                return Task.FromResult(true)
            }, stop.Token)
            await cleanupRelease.Task
        })
        try {
            await started.Task.WaitAsync(watchdog)
            using let owner = LockOwnerScope.Enter()
            using let canonical = lifecycle.PinSession("create-test")
            using let competing = canonical.Locks.Lifecycle.TryAcquireWrite("competing create")
            Assert.Null(competing)
            Assert.Null(engine.FindSession("create-test"))
            let shutdown = if queueShutdown {
                staged.ShutdownAsync(SessionShutdownKind.ServerShutdown, stop.Token,
                    trackClose: _ -> { closeDecided.TrySetResult() })
            } else { Task.CompletedTask }
            if queueShutdown { Assert.False(shutdown.IsCompleted) }
            host.Release.TrySetResult()
            await cleanupEntered.Task.WaitAsync(watchdog)
            Assert.True(staged.IsClosing)
            Assert.False(pending.IsCompleted)
            Assert.Null(engine.Routes.FindByNative("create-test"))
            let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> CreateAsync(connection, body).WaitAsync(watchdog))
            Assert.Empty(staged.Route!!.Events.Tail(1))
            if queueShutdown { Assert.False(shutdown.IsCompleted) }
            cleanupRelease.TrySetResult()
            await shutdown.WaitAsync(watchdog)
        } finally {
            host.Release.TrySetResult()
            closeDecided.TrySetResult()
            stop.Cancel()
            cleanupRelease.TrySetResult()
        }
        let error = await Assert.ThrowsAsync[InvalidOperationException](() -> pending.WaitAsync(watchdog))
        Assert.Equal("Host setup failed.", error.Message)
        Assert.True(staged.CloseCompletion.IsCompletedSuccessfully)
        Assert.Equal(LiveSessionPhase.Disposed, staged.Route!!.Phase)
        let retry = await CreateAsync(connection, body).WaitAsync(watchdog)
        Assert.Equal("create-test", retry.GetProperty("sessionId").GetString())
        Assert.NotSame(staged, engine.FindSession("create-test"))
    }

    @Fact
    public async func FailedColdResumeReleasesCanonicalWriterBeforeJoiningRetirement() Task {
        await using let engine = OpenTestEngine()
        let lifecycle = engine.Routes.Lifecycle
        let publicId = "cold-resume"
        let nativeId = "cold-native"
        let reserved = TaskCompletionSource[SessionScope](TaskCreationOptions.RunContinuationsAsynchronously)
        let fail = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let acquired = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let finish = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let stop = CancellationTokenSource()
        let pending = TestLiveness.RunDedicated[JsonElement](() -> lifecycle.RunConstructionAsync(publicId, nil, operation -> {
            let staged = engine.OpenSession(CancellationToken.None, publicId: publicId, nativeId: nativeId,
                allowNativeAlias: true, suppressStart: true, operation: operation)
            reserved.SetResult(staged)
            fail.Task.GetAwaiter().GetResult()
            throw InvalidOperationException("Cold resume setup failed.")
        }, CancellationToken.None).GetAwaiter().GetResult())
        var locks SessionLifecycleLocks
        try {
            let staged = await reserved.Task.WaitAsync(watchdog)
            {
                using let canonical = lifecycle.PinSession(publicId)
                locks = canonical.Locks
                using let owner = LockOwnerScope.Enter()
                using let probe = locks.Lifecycle.TryAcquireWrite("competing cold resume")
                Assert.Null(probe)
            }
            let _ = staged.Tasks.Spawn(async (token) -> {
                let closing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
                using let registration = token.Register(() -> closing.TrySetResult())
                await closing.Task
                let _ = await lifecycle.RunSessionAsync[bool](publicId, false, false, operation -> {
                    Assert.Same(locks, operation.Locks)
                    return Task.FromResult(true)
                }, stop.Token)
                acquired.SetResult()
                await finish.Task
            })
            fail.TrySetResult()
            await acquired.Task.WaitAsync(watchdog)
            Assert.False(pending.IsCompleted)
            Assert.False(staged.CloseCompletion.IsCompleted)
            Assert.Null(engine.FindSession(publicId))
            Assert.Null(engine.Routes.FindByNative(nativeId))
            let _ = Assert.Throws[InvalidOperationException](() -> engine.OpenSession(CancellationToken.None,
                publicId: publicId))
            let _ = Assert.Throws[InvalidOperationException](() -> engine.OpenSession(CancellationToken.None,
                publicId: "other", nativeId: nativeId, allowNativeAlias: true))
        } finally {
            fail.TrySetResult()
            stop.Cancel()
            finish.TrySetResult()
        }
        let error = await Assert.ThrowsAsync[InvalidOperationException](() -> pending.WaitAsync(watchdog))
        Assert.Equal("Cold resume setup failed.", error.Message)
        let retired = await reserved.Task.WaitAsync(watchdog)
        Assert.True(retired.CloseCompletion.IsCompletedSuccessfully)
        Assert.Equal(LiveSessionPhase.Disposed, retired.Route!!.Phase)
        using let replacementPin = lifecycle.PinSession(publicId)
        Assert.NotSame(locks, replacementPin.Locks)
        await using let replacement = engine.OpenSession(CancellationToken.None, publicId: publicId,
            nativeId: nativeId, allowNativeAlias: true)
        Assert.Same(replacement, engine.FindSession(publicId))
        Assert.Same(replacement, engine.Routes.FindByNative(nativeId)!!.Scope)
    }

    @Fact
    public async func ReusedWireRequestIdDoesNotShareTheFirstSessionsWriter() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        let pipe = Pipe()
        let replies = Channel.CreateUnbounded[JsonElement]()
        let sink = CaptureFrames(replies)
        let serving = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, sink, engine.Clock, () -> {}, CancellationToken.None)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        try {
            let first = await SendCreateAsync(pipe.Writer, replies.Reader, "first")
            Assert.Equal("first", first.GetProperty("sessionId").GetString())
            let lifecycle = engine.Routes.Lifecycle
            using let firstPin = lifecycle.PinSession("first")
            let held = HoldWriteAsync(firstPin.Locks.Lifecycle, release.Task)
            try {
                Assert.False(held.IsCompleted)
                let second = await SendCreateAsync(pipe.Writer, replies.Reader, "second")
                Assert.Equal("second", second.GetProperty("sessionId").GetString())
                using let secondPin = lifecycle.PinSession("second")
                Assert.NotSame(firstPin.Locks, secondPin.Locks)
            } finally {
                release.TrySetResult()
                await held.WaitAsync(watchdog)
            }
        } finally {
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func WireCreateRejectsExtensionBeforeConstructionOrAdoption(adopt bool) Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let owner = engine.OpenConnection(authenticated: true)
        using let extension = engine.OpenConnection(authenticated: true, extension: true)
        let name = "extension-create"
        let existing = if adopt {
            engine.OpenSession(CancellationToken.None, owner: owner, publicId: name, suppressStart: true)
        } else { nil }
        let pipe = Pipe()
        let replies = Channel.CreateUnbounded[JsonElement]()
        let serving = extension.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, CaptureFrames(replies),
            engine.Clock, () -> {}, CancellationToken.None)
        try {
            let _ = await pipe.Writer.WriteAsync(CreateRequest(name)).AsTask().WaitAsync(watchdog)
            let reply = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal(1, reply.GetProperty("id").GetInt32())
            let error = reply.GetProperty("error")
            Assert.Equal(-32022, error.GetProperty("code").GetInt32())
            Assert.Equal("session.create needs a local connection: stdio, the user-only local socket, or the connection that started the runtime.",
                error.GetProperty("message").GetString())
            let method = Assert.Single(error.GetProperty("data").EnumerateObject())
            Assert.Equal("method", method.Name)
            Assert.Equal("session.create", method.Value.GetString())
            if existing != nil {
                Assert.Same(existing, engine.FindSession(name))
                lock engine.SessionGate { Assert.Same(owner, Assert.Single(existing.Attachments.Snapshot())) }
            } else {
                Assert.Null(engine.FindSession(name))
            }
        } finally {
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    @Theory
    @InlineData(false, true)
    @InlineData(true, true)
    @InlineData(true, false)
    public async func WireCreateReplyPrecedesFilteredSessionEvents(adopt bool, includeChildDeltas bool) Task {
        let beforeReply = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseReply = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let hooks = RequestPipelineHooks{BeforeCreateReply: (_, _) -> {
            beforeReply.SetResult()
            return releaseReply.Task
        }}
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), ManualTimeProvider(),
            requestHooks: hooks)
        using let observer = engine.OpenConnection(authenticated: true)
        using let connection = engine.OpenConnection(authenticated: true)
        let observerFrames = Channel.CreateUnbounded[JsonElement]()
        let _ = observer.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(observerFrames), UnexpectedWriterFailure)
        let name = "wire-create"
        let existing = if adopt {
            engine.OpenSession(CancellationToken.None, owner: observer, publicId: name, suppressStart: true)
        } else { nil }
        let pipe = Pipe()
        let replies = Channel.CreateUnbounded[JsonElement]()
        let serving = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, CaptureFrames(replies),
            engine.Clock, () -> {}, CancellationToken.None)
        try {
            let _ = await pipe.Writer.WriteAsync(CreateRequest(name, includeChildDeltas: includeChildDeltas, streaming: true))
                .AsTask().WaitAsync(watchdog)
            await beforeReply.Task.WaitAsync(watchdog)
            let session = Assert.IsType[SessionScope](engine.FindSession(name))
            if adopt { Assert.Same(existing, session) }
            else { let _ = observer.AttachSession(session) }
            let _ = await session.Route!!.Events.EmitAsync(name, FixtureEmission("fixture.before_reply"),
                CancellationToken.None).WaitAsync(watchdog)
            AssertSessionEvent(await observerFrames.Reader.ReadAsync().AsTask().WaitAsync(watchdog), name, "fixture.before_reply")
            // Both recipients are in the same fanout batch. The reply cannot enqueue until that handoff releases the gate.
            releaseReply.SetResult()
            let reply = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal(name, AssertCreateReply(reply).GetProperty("sessionId").GetString())
            if !adopt {
                AssertSessionEvent(await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog), name, "session.start")
            }
            AssertSessionEvent(await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog), name, "fixture.before_reply")
            let _ = await session.Route!!.Events.EmitAsync(name,
                EventEmission("assistant.message_delta", JsonElement.Parse("{}"), Ephemeral: true, AgentId: "child"),
                CancellationToken.None).WaitAsync(watchdog)
            let _ = await session.Route!!.Events.EmitAsync(name, FixtureEmission("fixture.after_reply"),
                CancellationToken.None).WaitAsync(watchdog)
            AssertSessionEvent(await observerFrames.Reader.ReadAsync().AsTask().WaitAsync(watchdog), name, "assistant.message_delta")
            if includeChildDeltas {
                AssertSessionEvent(await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog), name, "assistant.message_delta")
            }
            AssertSessionEvent(await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog), name, "fixture.after_reply")
        } finally {
            releaseReply.TrySetResult()
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    @Fact
    public async func ConcurrentCreatesFlushOnlyTheirOwnEvents() Task {
        let entered = []TaskCompletionSource{CreateSignal(), CreateSignal()}
        let release = []TaskCompletionSource{CreateSignal(), CreateSignal()}
        let hooks = RequestPipelineHooks{BeforeCreateReply: (request, _) -> {
            let index = request.Message.Id.GetInt32() - 1
            entered[index].SetResult()
            return release[index].Task
        }}
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), requestHooks: hooks)
        using let connection = engine.OpenConnection(authenticated: true)
        let frames = Channel.CreateUnbounded[JsonElement]()
        let output = connection.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(frames), UnexpectedWriterFailure)
        let names = []string{"first-gated", "second-gated"}
        let snapshots = []string{"session.managed_settings_resolved", "session.custom_agents_updated"}
        try {
            let first = engine.Requests.Start(connection, Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest(names[0]))), output)
            let second = engine.Requests.Start(connection, Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest(names[1], id: 2))), output)
            await Task.WhenAll(entered[0].Task, entered[1].Task).WaitAsync(watchdog)
            for name in names {
                let session = engine.FindSession(name)!!
                let core = session.Route!!.Events
                let _ = await core.EmitAsync(name, FixtureEmission("fixture.discard") with { Ephemeral = true }, CancellationToken.None)
                for type in snapshots {
                    let _ = await core.EmitAsync(name, EventEmission(type, JsonElement.Parse("{\"revision\":1}")), CancellationToken.None)
                }
                await EmitWhileDeliveryContendsWithSessionWriteAsync(session, FixtureEmission("fixture.keep"))
                for type in snapshots {
                    let _ = await core.EmitAsync(name, EventEmission(type, JsonElement.Parse("{\"revision\":2}")), CancellationToken.None)
                }
            }
            for index in []int32{1, 0} {
                release[index].SetResult()
                await (if index == 0 { first } else { second }).Completion.WaitAsync(watchdog)
                let name = names[index]
                Assert.Equal(name, AssertCreateReply(await ReadCreateFrameAsync(frames), index + 1).GetProperty("sessionId").GetString())
                AssertSessionEvent(await ReadCreateFrameAsync(frames), name, "session.start")
                AssertSessionEvent(await ReadCreateFrameAsync(frames), name, "fixture.keep")
                for type in snapshots {
                    let snapshot = await ReadCreateFrameAsync(frames)
                    AssertSessionEvent(snapshot, name, type)
                    Assert.Equal(2, snapshot.GetProperty("params").GetProperty("event").GetProperty("data").GetProperty("revision").GetInt32())
                }
                await AssertCreateBoundaryAsync(output, frames)
            }
        } finally {
            for signal in release { signal.TrySetResult() }
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func CreateOnlyEmitsStreamingTypesWhenEnabled(streaming bool) Task {
        let entered = CreateSignal()
        let release = CreateSignal()
        let hooks = RequestPipelineHooks{BeforeCreateReply: (_, _) -> {
            entered.SetResult()
            return release.Task
        }}
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), requestHooks: hooks)
        using let connection = engine.OpenConnection(authenticated: true)
        let frames = Channel.CreateUnbounded[JsonElement]()
        let output = connection.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(frames), UnexpectedWriterFailure)
        let name = "streaming-create"
        let pending = engine.Requests.Start(connection,
            Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest(name, streaming: streaming))), output)
        try {
            await entered.Task.WaitAsync(watchdog)
            let session = engine.FindSession(name)!!
            let core = session.Route!!.Events
            let baseline = core.LastRecordedSequence
            using let subscription = core.SubscribeTyped()
            let types = []string{"assistant.message_start", "assistant.message_delta", "assistant.reasoning_delta",
                "assistant.tool_call_delta", "assistant.streaming_delta"}
            for type in types {
                let record = await core.TryEmitAsync(name, EventEmission(type, JsonElement.Parse("{}")), CancellationToken.None)
                Assert.Equal(streaming, record != nil)
            }
            release.SetResult()
            await pending.Completion.WaitAsync(watchdog)
            Assert.Equal(name, AssertCreateReply(await ReadCreateFrameAsync(frames)).GetProperty("sessionId").GetString())
            AssertSessionEvent(await ReadCreateFrameAsync(frames), name, "session.start")
            if streaming {
                for type in types { AssertSessionEvent(await ReadCreateFrameAsync(frames), name, type) }
            }
            await AssertCreateBoundaryAsync(output, frames)
            for type in types {
                let args = JsonElement.Parse("{\"sessionId\":\"$name\",\"eventType\":\"$type\",\"data\":{}}")
                let reply = Assert.IsType[CallbackResult](await session.InvokeHostEffectAsync("emit_event", args, CancellationToken.None))
                Assert.Equal(streaming ? JsonValueKind.String : JsonValueKind.Null, reply.Value.GetProperty("id").ValueKind)
            }
            await core.DrainAsync().WaitAsync(watchdog)
            await session.EventDelivery.DrainBeforeReplayAsync().WaitAsync(watchdog)
            Assert.Equal(baseline + (streaming ? 2L * types.Length : 0L), core.LastRecordedSequence)
            let expected = if streaming { types.Concat(types).ToArray() } else { Array.Empty[string]() }
            Assert.Equal[string](expected, core.TailEphemeral().Where(record -> record.Ordinal > baseline).Select(record -> record.Type))
            for type in expected {
                Assert.True(subscription.Reader.TryRead(out let record))
                Assert.Equal(type, record.Type)
            }
            Assert.False(subscription.Reader.TryRead(out _))
            if streaming {
                for type in types { AssertSessionEvent(await ReadCreateFrameAsync(frames), name, type) }
            }
            await AssertCreateBoundaryAsync(output, frames)
        } finally {
            release.TrySetResult()
        }
    }

    @Fact
    public async func AuthenticatedUnsubscribedConnectionsReceiveOneLifecycleUpdatePerDurableEvent() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let creator = engine.OpenConnection(authenticated: true)
        using let observer = engine.OpenConnection(authenticated: true)
        using let unauthenticated = engine.OpenConnection()
        let replies = Channel.CreateUnbounded[JsonElement]()
        let notices = Channel.CreateUnbounded[JsonElement]()
        let excluded = Channel.CreateUnbounded[JsonElement]()
        let codec = NdjsonCodec(Pipe().Reader)
        let output = creator.StartWriter(codec, CaptureFrames(replies, lifecycle: true), UnexpectedWriterFailure)
        let observing = observer.StartWriter(codec, CaptureFrames(notices, lifecycle: true), UnexpectedWriterFailure)
        let excludedOutput = unauthenticated.StartWriter(codec, CaptureFrames(excluded, lifecycle: true), UnexpectedWriterFailure)
        let name = "observed-create"
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest(name, streaming: true)))
        await engine.Requests.Start(creator, request, output).Completion.WaitAsync(watchdog)
        Assert.Equal(name, AssertCreateReply(await ReadCreateFrameAsync(replies)).GetProperty("sessionId").GetString())
        AssertLifecycle(await ReadCreateFrameAsync(replies), name, "session.created")
        AssertSessionEvent(await ReadCreateFrameAsync(replies), name, "session.start")
        AssertLifecycle(await ReadCreateFrameAsync(replies), name, "session.updated")
        let created = AssertLifecycle(await ReadCreateFrameAsync(notices), name, "session.created")
        let started = AssertLifecycle(await ReadCreateFrameAsync(notices), name, "session.updated")
        Assert.Equal(created.GetProperty("startTime").GetDateTimeOffset(), started.GetProperty("startTime").GetDateTimeOffset())
        Assert.False(created.TryGetProperty("summary", out _))
        let session = engine.FindSession(name)!!
        let core = session.Route!!.Events
        let records = List[RecordedSessionEvent]()
        records.Add(await core.EmitAsync(name,
            FixtureEmission("fixture.durable-one") with { Timestamp = "2026-12-25T20:00:00.001Z" }, CancellationToken.None))
        let _ = await core.EmitAsync(name, EventEmission("assistant.message_delta", JsonElement.Parse("{}")), CancellationToken.None)
        records.Add(await core.EmitAsync(name,
            FixtureEmission("fixture.durable-two") with { Timestamp = "2026-12-25T20:00:00.002Z" }, CancellationToken.None))
        await core.DrainAsync().WaitAsync(watchdog)
        await session.EventDelivery.DrainBeforeReplayAsync().WaitAsync(watchdog)
        for record in records {
            let metadata = AssertLifecycle(await ReadCreateFrameAsync(notices), name, "session.updated")
            Assert.Equal(record.Timestamp, metadata.GetProperty("modifiedTime").GetString())
        }
        await AssertCreateBoundaryAsync(observing, notices)
        await AssertCreateBoundaryAsync(excludedOutput, excluded)
    }

    @Fact
    public async func CreatedNonStreamingSessionPublishesPromptBeforeFirstTurn() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let creator = engine.OpenConnection(authenticated: true)
        let replies = Channel.CreateUnbounded[JsonElement]()
        let output = creator.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(replies, lifecycle: true), UnexpectedWriterFailure)
        let name = "create-and-prompt"
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest(name, streaming: false)))
        await engine.Requests.Start(creator, request, output).Completion.WaitAsync(watchdog)
        Assert.Equal(name, AssertCreateReply(await ReadCreateFrameAsync(replies)).GetProperty("sessionId").GetString())
        AssertLifecycle(await ReadCreateFrameAsync(replies), name, "session.created")
        AssertSessionEvent(await ReadCreateFrameAsync(replies), name, "session.start")
        AssertLifecycle(await ReadCreateFrameAsync(replies), name, "session.updated")

        let session = engine.FindSession(name)!!
        let route = session.Route!!
        let primary = EventEmission("user.message", JsonElement.Parse("{\"content\":\"example\",\"interactionId\":\"run\"}"))
        await EmitWhileDeliveryContendsWithSessionWriteAsync(session, primary)
        let model = ScriptedModelClient(engine.Clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        let work = TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState(), InteractionId: "run")
        using let run = route.QueueAndTurn.Cancellation.BeginRun()
        let _ = await route.TurnDriver.RunAsync(work, run).WaitAsync(watchdog)

        AssertSessionEvent(await ReadCreateFrameAsync(replies), name, "user.message")
        AssertLifecycle(await ReadCreateFrameAsync(replies), name, "session.updated")
        let started = Assert.Single(route.Events.Read(nil, 100), record -> record.Type == "session.run_started")
        let startedUpdate = AssertLifecycle(await ReadCreateFrameAsync(replies), name, "session.updated")
        Assert.Equal(started.Timestamp, startedUpdate.GetProperty("modifiedTime").GetString())
        let prompt = await ReadCreateFrameAsync(replies)
        AssertSessionEvent(prompt, name, "system.message")
        let recorded = prompt.GetProperty("params").GetProperty("event")
        Assert.False(string.IsNullOrWhiteSpace(recorded.GetProperty("data").GetProperty("content").GetString()))
        let updated = AssertLifecycle(await ReadCreateFrameAsync(replies), name, "session.updated")
        Assert.Equal(recorded.GetProperty("timestamp").GetString(), updated.GetProperty("modifiedTime").GetString())
        AssertSessionEvent(await ReadCreateFrameAsync(replies), name, "assistant.turn_start")
    }

    private async func EmitWhileDeliveryContendsWithSessionWriteAsync(session SessionScope, emission EventEmission) Task {
        let route = session.Route!!
        let delivery = session.EventDelivery
        await route.Events.DrainAsync().WaitAsync(watchdog)
        await delivery.DrainForCreateAsync().WaitAsync(watchdog)
        let selecting = CreateSignal()
        let release = CreateSignal()
        let failed = CreateSignal()
        delivery.BeforeSelectionForTest = () -> {
            selecting.TrySetResult()
            release.Task.GetAwaiter().GetResult()
        }
        delivery.BeforeFailureCloseForTest = () -> { failed.TrySetResult() }
        try {
            let _ = await route.Events.EmitAsync(session.PublicId, emission, CancellationToken.None)
            await selecting.Task.WaitAsync(watchdog)
            using let owner = LockOwnerScope.Enter()
            using let write = route.StateLock.TryAcquireWrite("overlap lifecycle delivery")!!
            release.SetResult()
            let drained = delivery.DrainForCreateAsync()
            let _ = await Task.WhenAny(drained, failed.Task).WaitAsync(watchdog)
            Assert.False(delivery.HasFailed, "Lifecycle delivery must not fail while session state is being written.")
        } finally {
            release.TrySetResult()
            delivery.BeforeSelectionForTest = nil
            delivery.BeforeFailureCloseForTest = nil
        }
    }

    @Fact
    public async func CancelledAdoptionReceivesCommittedLifecycleAsAnObserver() Task {
        let firstReady = CreateSignal()
        let secondReady = CreateSignal()
        let releaseFirst = CreateSignal()
        let releaseSecond = CreateSignal()
        let hooks = RequestPipelineHooks{BeforeCreateReply: (request, token) -> {
            if request.Message.Id.GetInt32() == 1 {
                firstReady.SetResult()
                return releaseFirst.Task
            }
            secondReady.SetResult()
            return releaseSecond.Task.WaitAsync(token)
        }}
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), requestHooks: hooks)
        using let first = engine.OpenConnection(authenticated: true)
        using let second = engine.OpenConnection(authenticated: true)
        using let cancel = CancellationTokenSource()
        let name = "cancelled-adoption"
        let replies = Channel.CreateUnbounded[JsonElement]()
        let notices = Channel.CreateUnbounded[JsonElement]()
        let codec = NdjsonCodec(Pipe().Reader)
        let firstWriter = first.StartWriter(codec, CaptureFrames(replies, lifecycle: true), UnexpectedWriterFailure)
        let secondWriter = second.StartWriter(codec, CaptureFrames(notices, lifecycle: true), UnexpectedWriterFailure)
        let creating = engine.Requests.Start(first,
            Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest(name))), firstWriter)
        try {
            await firstReady.Task.WaitAsync(watchdog)
            let adopting = engine.Requests.Start(second,
                Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest(name, id: 2))), secondWriter, cancel.Token)
            await secondReady.Task.WaitAsync(watchdog)
            releaseFirst.SetResult()
            await creating.Completion.WaitAsync(watchdog)
            AssertCreateReply(await ReadCreateFrameAsync(replies))
            let session = engine.FindSession(name)!!
            let core = session.Route!!.Events
            let record = await core.EmitAsync(name, FixtureEmission("fixture.committed"), CancellationToken.None)
            await core.DrainAsync().WaitAsync(watchdog)
            await session.EventDelivery.DrainForCreateAsync().WaitAsync(watchdog)
            await AssertCreateBoundaryAsync(secondWriter, notices)
            cancel.Cancel()
            await adopting.Completion.WaitAsync(watchdog)
            let reply = await ReadCreateFrameAsync(notices)
            Assert.Equal(2, reply.GetProperty("id").GetInt32())
            Assert.Equal(RequestErrorCode.RequestCancelled, reply.GetProperty("error").GetProperty("code").GetInt32())
            AssertLifecycle(await ReadCreateFrameAsync(notices), name, "session.created")
            AssertLifecycle(await ReadCreateFrameAsync(notices), name, "session.updated")
            let updated = AssertLifecycle(await ReadCreateFrameAsync(notices), name, "session.updated")
            Assert.Equal(record.Timestamp, updated.GetProperty("modifiedTime").GetString())
            await AssertCreateBoundaryAsync(secondWriter, notices)
            Assert.True(second.IsOpen())
            Assert.False(second.HasOwningAttachment(session))
        } finally {
            releaseFirst.TrySetResult()
            releaseSecond.TrySetResult()
        }
    }

    @Theory
    @InlineData("session.detach", false)
    @InlineData("session.destroy", false)
    @InlineData("session.detach", true)
    public async func LastOwnerReleaseWaitsForAdoptionReply(method string, commit bool) Task {
        let ready = CreateSignal()
        let release = CreateSignal()
        let hooks = RequestPipelineHooks{BeforeCreateReply: (_, token) -> {
            ready.SetResult()
            return release.Task.WaitAsync(token)
        }}
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), requestHooks: hooks)
        using let owner = engine.OpenConnection(authenticated: true)
        using let adopter = engine.OpenConnection(authenticated: true)
        using let cancel = CancellationTokenSource()
        let id = "adoption-before-close"
        let frames = Channel.CreateUnbounded[JsonElement]()
        let replies = Channel.CreateUnbounded[JsonElement]()
        let codec = NdjsonCodec(Pipe().Reader)
        let _ = owner.StartWriter(codec, CaptureFrames(frames), UnexpectedWriterFailure)
        let _ = await CreateAsync(owner, "{\"sessionId\":\"$id\",\"availableTools\":[]}")
        let session = engine.FindSession(id)!!
        AssertSessionEvent(await ReadCreateFrameAsync(frames), id, "session.start")
        let writer = adopter.StartWriter(codec, CaptureFrames(replies), UnexpectedWriterFailure)
        let adopting = engine.Requests.Start(adopter,
            Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest(id))), writer, cancel.Token)
        try {
            await ready.Task.WaitAsync(watchdog)
            let closing = CloseRpcAsync(owner, method, session)
            Assert.False(closing.IsCompleted)
            Assert.True(owner.HasOwningAttachment(session))
            if commit { release.SetResult() } else { cancel.Cancel() }
            await adopting.Completion.WaitAsync(watchdog)
            let reply = await ReadCreateFrameAsync(replies)
            Assert.True(await closing)
            if commit {
                AssertCreateReply(reply)
                Assert.Same(session, engine.FindSession(id))
                Assert.True(adopter.HasOwningAttachment(session))
                Assert.False(owner.HasOwningAttachment(session))
                Assert.False(session.CloseCompletion.IsCompleted)
            } else {
                Assert.Equal(RequestErrorCode.RequestCancelled, reply.GetProperty("error").GetProperty("code").GetInt32())
                AssertSessionEvent(await ReadCreateFrameAsync(frames), id, "session.shutdown")
                Assert.False(engine.Routes.IsRegistered(session.Route!!.Key))
            }
        } finally { release.TrySetResult() }
    }

    @Fact
    public async func CommittedCreatePublishesDurableUpdatesDuringClose() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let creator = engine.OpenConnection(authenticated: true)
        using let observer = engine.OpenConnection(authenticated: true)
        let codec = NdjsonCodec(Pipe().Reader)
        let replies = Channel.CreateUnbounded[JsonElement]()
        let notices = Channel.CreateUnbounded[JsonElement]()
        let output = creator.StartWriter(codec, CaptureFrames(replies), UnexpectedWriterFailure)
        let observing = observer.StartWriter(codec, CaptureFrames(notices, lifecycle: true), UnexpectedWriterFailure)
        let name = "close-drain"
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest(name)))
        await engine.Requests.Start(creator, request, output).Completion.WaitAsync(watchdog)
        AssertCreateReply(await ReadCreateFrameAsync(replies))
        AssertLifecycle(await ReadCreateFrameAsync(notices), name, "session.created")
        AssertLifecycle(await ReadCreateFrameAsync(notices), name, "session.updated")
        let session = engine.FindSession(name)!!
        let selecting = CreateSignal()
        let release = CreateSignal()
        session.EventDelivery.BeforeSelectionForTest = () -> {
            selecting.TrySetResult()
            release.Task.GetAwaiter().GetResult()
        }
        try {
            let record = await session.Route!!.Events.EmitAsync(name, FixtureEmission("fixture.before_close"), CancellationToken.None)
            await selecting.Task.WaitAsync(watchdog)
            session.Dispose()
            Assert.True(session.IsClosing)
            release.SetResult()
            await session.CloseCompletion.WaitAsync(watchdog)
            let updated = AssertLifecycle(await ReadCreateFrameAsync(notices), name, "session.updated")
            Assert.Equal(record.Timestamp, updated.GetProperty("modifiedTime").GetString())
            await AssertCreateBoundaryAsync(observing, notices)
        } finally {
            release.TrySetResult()
        }
    }

    @Fact
    public async func GateFailureWorkerDestroysUnacceptedCreateExactlyOnce() Task {
        let beforeReply = CreateSignal()
        let releaseReply = CreateSignal()
        let hooks = RequestPipelineHooks{BeforeCreateReply: (_, _) -> {
            beforeReply.SetResult()
            return releaseReply.Task
        }}
        using let host = GatedConstructionHost(false)
        host.Release.SetResult()
        await using let engine = OpenTestEngine(host, requestHooks: hooks)
        using let connection = engine.OpenConnection(authenticated: true)
        let replies = Channel.CreateUnbounded[JsonElement]()
        let output = connection.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(replies, lifecycle: true), UnexpectedWriterFailure)
        let name = "failed-create-gate"
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest(name)))
        let pending = engine.Requests.Start(connection, request, output)
        try {
            await beforeReply.Task.WaitAsync(watchdog)
            let session = engine.FindSession(name)!!
            lock engine.SessionGate { session.EventDelivery.FailCreateGateLocked() }
            await session.CloseCompletion.WaitAsync(watchdog)
            Assert.False(pending.IsCompleted)
            Assert.Equal(1, host.DestroyCount)
            releaseReply.SetResult()
            await pending.Completion.WaitAsync(watchdog)
            let reply = await ReadCreateFrameAsync(replies)
            Assert.Equal(RequestErrorCode.InternalError, reply.GetProperty("error").GetProperty("code").GetInt32())
            await AssertCreateBoundaryAsync(output, replies)
            Assert.Equal(1, host.DestroyCount)
            Assert.Null(engine.FindSession(name))
        } finally {
            releaseReply.TrySetResult()
        }
    }

    private func CreateSignal() TaskCompletionSource -> TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

    private func ReadCreateFrameAsync(frames Channel[JsonElement]) Task[JsonElement] ->
        frames.Reader.ReadAsync().AsTask().WaitAsync(watchdog)

    private async func AssertCreateBoundaryAsync(writer OutboundFrameWriter, frames Channel[JsonElement]) Task {
        Assert.True(writer.TryEnqueue(Encoding.UTF8.GetBytes("{\"boundary\":true}")))
        let frame = await ReadCreateFrameAsync(frames)
        Assert.True(frame.TryGetProperty("boundary", out _), frame.GetRawText())
    }

    private func AssertLifecycle(frame JsonElement, name string, type string) JsonElement {
        Assert.Equal("session.lifecycle", frame.GetProperty("method").GetString())
        let parameters = frame.GetProperty("params")
        Assert.Equal(name, parameters.GetProperty("sessionId").GetString())
        Assert.Equal(type, parameters.GetProperty("type").GetString())
        return parameters.GetProperty("metadata")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func RejectedWireCreateReplyDiscardsAttachment(adopt bool) Task {
        let beforeReply = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseReply = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let hooks = RequestPipelineHooks{BeforeCreateReply: (request, _) -> {
            if request.Message.Id.GetInt32() != 1 { return Task.CompletedTask }
            beforeReply.SetResult()
            return releaseReply.Task
        }}
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), ManualTimeProvider(),
            requestHooks: hooks)
        using let first = engine.OpenConnection(authenticated: true)
        using let connection = engine.OpenConnection(authenticated: true)
        let name = "rejected-create"
        let existing = if adopt {
            engine.OpenSession(CancellationToken.None, owner: first, publicId: name, suppressStart: true)
        } else { nil }
        let replies = Channel.CreateUnbounded[JsonElement]()
        let output = connection.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(replies), UnexpectedWriterFailure)
        // Keep the request handle so we can inspect attachments after dispatch settles, without closing the connection.
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest(name)))
        let pending = engine.Requests.Start(connection, request, output)
        try {
            await beforeReply.Task.WaitAsync(watchdog)
            let session = Assert.IsType[SessionScope](engine.FindSession(name))
            Assert.True(connection.HasOwningAttachment(session))
            Assert.True(output.Complete())
            releaseReply.SetResult()
            await pending.Completion.WaitAsync(watchdog)
            await output.Completion.WaitAsync(watchdog)
            Assert.True(connection.IsOpen())
            Assert.False(connection.HasOwningAttachment(session))
            Assert.False(replies.Reader.TryRead(out _))
            if adopt {
                Assert.Same(existing, session)
                Assert.True(first.HasOwningAttachment(session))
                Assert.Same(session, engine.FindSession(name))
            } else {
                Assert.Null(engine.FindSession(name))
                Assert.Equal(LiveSessionPhase.Disposed, session.Route!!.Phase)
                let retryOutput = first.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(replies), UnexpectedWriterFailure)
                let retry = Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest(name, id: 2)))
                await engine.Requests.Start(first, retry, retryOutput).Completion.WaitAsync(watchdog)
                let reply = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
                Assert.Equal(name, AssertCreateReply(reply, expectedId: 2).GetProperty("sessionId").GetString())
                Assert.NotSame(session, engine.FindSession(name))
            }
        } finally {
            releaseReply.TrySetResult()
        }
    }

    @Fact
    public async func PendingCreateCannotBeResumedAttachedOrInspectedBeforeItsReplyFails() Task {
        let beforeReply = CreateSignal()
        let releaseReply = CreateSignal()
        let hooks = RequestPipelineHooks{BeforeCreateReply: (_, _) -> {
            beforeReply.SetResult()
            return releaseReply.Task
        }}
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), ManualTimeProvider(),
            requestHooks: hooks)
        using let creator = engine.OpenConnection(authenticated: true)
        using let peer = engine.OpenConnection(authenticated: true)
        let name = "uncommitted-create"
        let creatorFrames = Channel.CreateUnbounded[JsonElement]()
        let peerFrames = Channel.CreateUnbounded[JsonElement]()
        let creatorOutput = creator.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(creatorFrames), UnexpectedWriterFailure)
        let peerOutput = peer.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(peerFrames), UnexpectedWriterFailure)
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest(name)))
        let pending = engine.Requests.Start(creator, request, creatorOutput)
        try {
            await beforeReply.Task.WaitAsync(watchdog)
            let session = Assert.IsType[SessionScope](engine.FindSession(name))
            Assert.True(creatorOutput.Complete())

            await StartResume(engine, peer, peerOutput, 2, "{\"sessionId\":\"$name\"}").WaitAsync(watchdog)
            let reply = await ReadCreateFrameAsync(peerFrames)
            let attached = await engine.AttachLiveSessionAsync(name, peer, CancellationToken.None).WaitAsync(watchdog)

            peer.RecordClient(nil, false, true)
            for method in []string{"session.metadata.snapshot", "session.metadata.isProcessing", "session.metadata.activity"} {
                let read = Assert.IsType[Request](JsonRpcClassifier.Classify(Encoding.UTF8.GetBytes(
                    "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"$method\",\"params\":{\"sessionId\":\"$name\"}}")))
                await engine.Requests.Start(peer, read, peerOutput).Completion.WaitAsync(watchdog)
                let error = (await ReadCreateFrameAsync(peerFrames)).GetProperty("error")
                Assert.Contains("Session not found for sessionId: $name", error.GetProperty("message").GetString())
            }

            releaseReply.SetResult()
            await pending.Completion.WaitAsync(watchdog)
            await creatorOutput.Completion.WaitAsync(watchdog)
            Assert.Equal(2, reply.GetProperty("id").GetInt32())
            Assert.Contains("Session not found for sessionId: $name", reply.GetProperty("error").GetProperty("message").GetString())
            Assert.Equal("not_found", attached.Status)
            Assert.Null(attached.Handle)
            Assert.False(peer.HasOwningAttachment(session))
            Assert.False(creatorFrames.Reader.TryRead(out _))
            Assert.Null(engine.FindSession(name))
            Assert.Equal(LiveSessionPhase.Disposed, session.Route!!.Phase)
        } finally {
            releaseReply.TrySetResult()
        }
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(true, true)
    public async func OverlappingWireCreatesRetireOnlyWhenEveryReplyFails(rejectFirst bool, rejectBoth bool) Task {
        let beforeFirst = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let beforeSecond = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseFirst = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseSecond = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let hooks = RequestPipelineHooks{BeforeCreateReply: (request, _) -> {
            if request.Message.Id.GetInt32() == 1 {
                beforeFirst.SetResult()
                return releaseFirst.Task
            }
            beforeSecond.SetResult()
            return releaseSecond.Task
        }}
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), ManualTimeProvider(),
            requestHooks: hooks)
        using let connection = engine.OpenConnection(authenticated: true)
        let replies = Channel.CreateUnbounded[JsonElement]()
        let codec = NdjsonCodec(Pipe().Reader)
        let output = connection.StartWriter(codec, CaptureFrames(replies), UnexpectedWriterFailure)
        // Reject one publication without closing the writer shared by the connection's live events and second reply.
        let rejected = OutboundFrameWriter(connection.Tasks, codec, CaptureFrames(replies), UnexpectedWriterFailure)
        Assert.True(rejected.Complete())
        let name = "overlapping-create"
        using let peer = if rejectBoth { engine.OpenConnection(authenticated: true) } else { nil }
        let secondOutput = if peer == nil { output } else {
            let refused = peer.StartWriter(codec, CaptureFrames(replies), UnexpectedWriterFailure)
            Assert.True(refused.Complete())
            refused
        }
        let first = engine.Requests.Start(connection, Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest(name))), rejected)
        try {
            await beforeFirst.Task.WaitAsync(watchdog)
            let session = Assert.IsType[SessionScope](engine.FindSession(name))
            let secondRequest = Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest(name, id: 2)))
            let second = engine.Requests.Start(peer ?? connection, secondRequest, secondOutput)
            await beforeSecond.Task.WaitAsync(watchdog)
            if rejectFirst {
                releaseFirst.SetResult()
                await first.Completion.WaitAsync(watchdog)
                Assert.Same(session, engine.FindSession(name))
                Assert.True((peer ?? connection).HasOwningAttachment(session))
            }
            releaseSecond.SetResult()
            await second.Completion.WaitAsync(watchdog)
            if rejectBoth {
                Assert.Null(engine.FindSession(name))
                Assert.Equal(LiveSessionPhase.Disposed, session.Route!!.Phase)
                Assert.False(replies.Reader.TryRead(out _))
                return
            }
            let reply = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal(name, AssertCreateReply(reply, expectedId: 2).GetProperty("sessionId").GetString())
            AssertSessionEvent(await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog), name, "session.start")
            if !rejectFirst {
                Assert.False(first.IsCompleted)
                releaseFirst.SetResult()
                await first.Completion.WaitAsync(watchdog)
            }
            Assert.True(connection.HasOwningAttachment(session))
            let _ = await session.Route!!.Events.EmitAsync(name, FixtureEmission("fixture.after_rejection"),
                CancellationToken.None).WaitAsync(watchdog)
            AssertSessionEvent(await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog), name, "fixture.after_rejection")
        } finally {
            releaseFirst.TrySetResult()
            releaseSecond.TrySetResult()
        }
    }

    @Fact
    public async func EofBeforeCreateReplyRetiresTheUnacceptedRoute() Task {
        let beforeReply = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseReply = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let inputEnded = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let continueClose = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let writerReady = TaskCompletionSource[OutboundFrameWriter](TaskCreationOptions.RunContinuationsAsynchronously)
        let hooks = RequestPipelineHooks{BeforeCreateReply: (_, _) -> {
            beforeReply.SetResult()
            return releaseReply.Task
        }}
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), requestHooks: hooks)
        using let connection = engine.OpenConnection(authenticated: true)
        using let observer = engine.OpenConnection(authenticated: true)
        let notices = Channel.CreateUnbounded[JsonElement]()
        let observing = observer.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(notices, lifecycle: true), UnexpectedWriterFailure)
        let pipe = Pipe()
        let replies = Channel.CreateUnbounded[JsonElement]()
        let serving = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, CaptureFrames(replies, lifecycle: true),
            engine.Clock, () -> {}, CancellationToken.None, onWriter: writer -> writerReady.SetResult(writer),
            onInputEnd: () -> {
                inputEnded.SetResult()
                continueClose.Task.GetAwaiter().GetResult()
            })
        try {
            let output = await writerReady.Task.WaitAsync(watchdog)
            let request = Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest("eof-create")))
            let pending = engine.Requests.Start(connection, request, output)
            await beforeReply.Task.WaitAsync(watchdog)
            let session = Assert.IsType[SessionScope](engine.FindSession("eof-create"))
            await session.Route!!.Events.DrainAsync().WaitAsync(watchdog)
            await session.EventDelivery.DrainForCreateAsync().WaitAsync(watchdog)
            await AssertCreateBoundaryAsync(observing, notices)
            pipe.Writer.Complete()
            await inputEnded.Task.WaitAsync(watchdog)
            Assert.Equal[ConnectionCloseReason?](ConnectionCloseReason.PeerEof, connection.CloseReason)
            Assert.True(output.IsAccepting)
            lock engine.SessionGate { Assert.False(session.Attachments.HasOwners) }
            releaseReply.SetResult()
            await pending.Completion.WaitAsync(watchdog)
            Assert.Equal(LiveSessionPhase.Disposed, session.Route!!.Phase)
            Assert.Null(engine.FindSession("eof-create"))
        } finally {
            releaseReply.TrySetResult()
            continueClose.TrySetResult()
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
        Assert.False(replies.Reader.TryRead(out _))
        await AssertCreateBoundaryAsync(observing, notices)
    }

    @Fact
    public async func RejectedCreateDestroysResourcesWhenShutdownSkipsHostRelease() Task {
        let beforeReply = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseReply = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let beforeRelease = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let continueShutdown = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let joined = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let hooks = RequestPipelineHooks{BeforeCreateReply: (_, _) -> {
            beforeReply.SetResult()
            return releaseReply.Task
        }}
        using let host = GatedConstructionHost(false)
        host.Release.SetResult()
        await using let engine = OpenTestEngine(host, requestHooks: hooks)
        using let connection = engine.OpenConnection(authenticated: true)
        let replies = Channel.CreateUnbounded[JsonElement]()
        let output = connection.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(replies), UnexpectedWriterFailure)
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest("shutdown-create")))
        let pending = engine.Requests.Start(connection, request, output)
        var shutdown Task? = nil
        try {
            await beforeReply.Task.WaitAsync(watchdog)
            let session = Assert.IsType[SessionScope](engine.FindSession("shutdown-create"))
            session.WorkerJoinReachedForTest = joined
            shutdown = Task.Run(() -> session.ShutdownAsync(SessionShutdownKind.ServerShutdown, CancellationToken.None,
                checkActive: () -> {
                    if beforeRelease.TrySetResult() { continueShutdown.Task.GetAwaiter().GetResult() }
                }))
            await beforeRelease.Task.WaitAsync(watchdog)
            Assert.True(output.Complete())
            releaseReply.SetResult()
            await joined.Task.WaitAsync(watchdog)
            Assert.True(session.IsClosing)
        } finally {
            releaseReply.TrySetResult()
            continueShutdown.TrySetResult()
            if shutdown != nil { await shutdown.WaitAsync(watchdog) }
            await pending.Completion.WaitAsync(watchdog)
        }
        Assert.Equal(1, host.DestroyCount)
        Assert.Null(engine.FindSession("shutdown-create"))
    }

    private async func SendCreateAsync(writer PipeWriter, replies ChannelReader[JsonElement], name string) Task[JsonElement] {
        let _ = await writer.WriteAsync(CreateRequest(name)).AsTask().WaitAsync(watchdog)
        let result = AssertCreateReply(await replies.ReadAsync().AsTask().WaitAsync(watchdog))
        AssertSessionEvent(await replies.ReadAsync().AsTask().WaitAsync(watchdog), name, "session.start")
        return result
    }

    private func CreateRequest(name string, id int32 = 1, includeChildDeltas bool = true, streaming bool = false) ReadOnlyMemory[uint8] {
        let filter = if includeChildDeltas { "" } else { ",\"includeSubAgentStreamingEvents\":false" }
        let stream = if streaming { "true" } else { "false" }
        return ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(
            "{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"session.create\",\"params\":{\"sessionId\":\"$name\",\"availableTools\":[],\"streaming\":$stream$filter}}\n"))
    }

    private func CaptureFrames(frames Channel[JsonElement], lifecycle bool = false,
                               configuration bool = false) IOutboundFrameSink ->
        InProcessFrameSink(frame -> {
            let body = JsonElement.Parse(frame.Span)
            if body.TryGetProperty("method", out let method) {
                if !lifecycle && method.ValueEquals("session.lifecycle") { return }
                if !configuration && method.ValueEquals("session.event") {
                    let item = body.GetProperty("params").GetProperty("event")
                    if item.GetProperty("type").ValueEquals("session.info") &&
                        item.GetProperty("data").GetProperty("infoType").ValueEquals("configuration") { return }
                }
            }
            let _ = frames.Writer.TryWrite(body)
        })

    private func UnexpectedWriterFailure(error Exception) { throw InvalidOperationException("Writer failed.", error) }

    private func AssertCreateReply(reply JsonElement, expectedId int32 = 1) JsonElement {
        Assert.True(reply.TryGetProperty("id", out let id), "Expected the create reply first, got: ${reply.GetRawText()}")
        Assert.Equal(expectedId, id.GetInt32())
        Assert.True(reply.TryGetProperty("result", out _), reply.GetRawText())
        return reply.GetProperty("result")
    }

    private func AssertSessionEvent(message JsonElement, sessionId string, type string) {
        Assert.Equal("session.event", message.GetProperty("method").GetString())
        let parameters = message.GetProperty("params")
        Assert.Equal(sessionId, parameters.GetProperty("sessionId").GetString())
        let event = parameters.GetProperty("event")
        if type.StartsWith("fixture.", StringComparison.Ordinal) {
            Assert.Equal("session.info", event.GetProperty("type").GetString())
            Assert.Equal(type, event.GetProperty("data").GetProperty("message").GetString())
        } else {
            Assert.Equal(type, event.GetProperty("type").GetString())
        }
    }

    // Only catalog-public types are delivered, so fixture markers travel as session.info notifications.
    private func FixtureEmission(marker string) EventEmission ->
        EventEmission("session.info", JsonElement.Parse("{\"infoType\":\"notification\",\"message\":\"$marker\"}"))

    @Fact
    public async func HostFailureAfterOpenDoesNotPublishTheReservation() Task {
        let opened = TaskCompletionSource[SessionScope](TaskCreationOptions.RunContinuationsAsynchronously)
        let fail = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let host = GatedConstructionHost(false, afterOpen: (session SessionScope) -> {
            if !opened.TrySetResult(session) { return }
            fail.Task.GetAwaiter().GetResult()
            throw InvalidOperationException("Host work after open failed.")
        })
        host.Release.SetResult()
        await using let engine = OpenTestEngine(host)
        using let connection = engine.OpenConnection(authenticated: true)
        let replies = Channel.CreateUnbounded[JsonElement]()
        let output = connection.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(replies), UnexpectedWriterFailure)
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest("late-fault")))
        let create = engine.Requests.Start(connection, request, output)
        try {
            let staged = await opened.Task.WaitAsync(watchdog)
            Assert.Null(engine.FindSession("late-fault"))
            lock engine.SessionGate { Assert.Same(connection, Assert.Single(staged.Attachments.Snapshot())) }
            Assert.Equal(LiveSessionPhase.Constructing, staged.Route!!.Phase)
            Assert.Empty(staged.Route!!.Events.Tail(1))
        } finally {
            fail.TrySetResult()
        }
        await create.Completion.WaitAsync(watchdog)
        let reply = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
        let error = reply.GetProperty("error")
        Assert.Equal(-32603, error.GetProperty("code").GetInt32())
        Assert.Equal("Request session.create failed with message: Host work after open failed.", error.GetProperty("message").GetString())
        let retired = await opened.Task.WaitAsync(watchdog)
        Assert.True(retired.CloseCompletion.IsCompletedSuccessfully)
        Assert.Equal(LiveSessionPhase.Disposed, retired.Route!!.Phase)
        Assert.Empty(retired.Route!!.Events.Tail(1))
        Assert.Null(engine.FindSession("late-fault"))
        lock engine.SessionGate { Assert.Empty(retired.Attachments.Snapshot()) }
        let retry = await CreateAsync(connection, "{\"sessionId\":\"late-fault\",\"availableTools\":[]}")
        Assert.Equal("late-fault", retry.GetProperty("sessionId").GetString())
        Assert.Equal("session.start", Assert.Single(engine.FindSession("late-fault")!!.Route!!.Events.Tail(2)).Snapshot().Type)
    }

    @Theory
    @InlineData("false", false)
    @InlineData("{\"enabled\":false}", false)
    @InlineData("true", true)
    public async func CreateAdvertisesLocalContextOnlyWithTheSessionDirectoryEnabled(option string, enabled bool) Task {
        using let directory = TestTempDirectory("create-state-root")
        let host = GatedConstructionHost(false)
        await using let engine = OpenTestEngine(host, dataDirectory: directory.Path)
        using let releaseOnExit = host
        using let connection = engine.OpenConnection(authenticated: true)
        let body = "{\"sessionId\":\"local-context\",\"availableTools\":[],\"infiniteSessions\":$option}"
        let create = TestLiveness.RunDedicated[JsonElement](() -> CreateAsync(connection, body).GetAwaiter().GetResult())
        try {
            let staged = await host.Constructing.Task.WaitAsync(watchdog)
            Assert.NotNull(engine.SessionStateRoot)
            Assert.Equal(enabled, staged.LocalContext != nil)
        } finally {
            host.Release.TrySetResult()
        }
        let descriptor = await create.WaitAsync(watchdog)
        Assert.Equal(enabled, descriptor.TryGetProperty("sessionDirectory", out let stateDirectory))
        if enabled { Assert.Equal(Path.Combine(engine.SessionStateRoot!!, "local-context"), stateDirectory.GetString()) }
    }

    @Theory
    @InlineData("\"enableFileChangeTracking\":true,\"infiniteSessions\":true", false, true)
    @InlineData("\"enableFileChangeTracking\":true,\"infiniteSessions\":true", true, false)
    @InlineData("\"infiniteSessions\":true", false, false)
    @InlineData("\"enableFileChangeTracking\":false,\"infiniteSessions\":true", false, false)
    public async func FileChangeTrackingStartsOnlyForOptedInRootSessions(options string, subagent bool, tracks bool) Task {
        using let directory = TestTempDirectory("rewind-enablement")
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine(), dataDirectory: directory.Path)
        using let connection = engine.OpenConnection(authenticated: true)
        let token = CancellationToken.None
        let _ = await CreateAsync(connection, "{\"sessionId\":\"rewind-parent\",\"availableTools\":[]}")
        let body = JsonElement.Parse("{\"sessionId\":\"rewind-session\",\"availableTools\":[],$options}")
        let _ = await SessionCreate.CreateAsync(connection, body, token,
            creator: if subagent { engine.FindSession("rewind-parent") } else { nil })
        let route = engine.FindSession("rewind-session")!!.Route!!
        Assert.Equal(tracks, route.Rewind.Manager != nil)
        guard let manager = route.Rewind.Manager else { return }
        let files = RecordingExecutionTarget()
        // Nothing is captured before the first root user message starts a turn.
        Assert.Null(await manager.StageAsync("/work/file", files, token))
        let _ = await route.Events.EmitAsync("rewind-session", EventEmission("user.message",
            JsonElement.Parse("{\"content\":\"steer\",\"delivery\":\"steering\"}")), token)
        Assert.Null(await manager.StageAsync("/work/file", files, token))
        let _ = await route.Events.EmitAsync("rewind-session", EventEmission("user.message",
            JsonElement.Parse("{\"content\":\"change it\"}")), token)
        let lease = Assert.IsAssignableFrom[IFileCaptureLease](await manager.StageAsync("/work/file", files, token))
        lease.ReleaseUnchanged()
        Assert.Empty(await manager.ReadSnapshotsAsync(token))
    }

    private async func CreateAsync(connection ConnectionScope, body string) Task[JsonElement] {
        let pending = connection.Dispatch("session.create", JsonElement.Parse(body), nil, CancellationToken.None)
        return await Assert.IsType[NativeResult](pending).Response.WaitAsync(watchdog)
    }

    @Fact
    public func LifecycleTransitionTable() {
        let valid = Dictionary[(LiveSessionPhase, LiveSessionTransition), LiveSessionPhase]{
            [(LiveSessionPhase.Constructing, LiveSessionTransition.Activate)] = LiveSessionPhase.LiveUnsaved,
            [(LiveSessionPhase.Constructing, LiveSessionTransition.Rollback)] = LiveSessionPhase.Disposed,
            [(LiveSessionPhase.LiveUnsaved, LiveSessionTransition.Dispose)] = LiveSessionPhase.Disposed
        }
        for phase in Enum.GetValues[LiveSessionPhase]() {
            for transition in Enum.GetValues[LiveSessionTransition]() {
                if valid.TryGetValue((phase, transition), out let next) {
                    Assert.Equal(next, LiveSession.NextPhase(phase, transition))
                } else {
                    let _ = Assert.Throws[InvalidOperationException](() -> LiveSession.NextPhase(phase, transition))
                }
            }
        }
    }

    @Fact
    public async func LiveSendAdmissionRespectsRegistryAndSessionLockOrder() Task {
        await using let engine = OpenTestEngine()
        await using let session = engine.OpenSession(CancellationToken.None, publicId: "send-lock-order")
        let state = session.Route!!.QueueAndTurn
        let id = await state.Admission.SendAsync(JsonElement.Parse("{\"prompt\":\"hold\"}"),
            options: SendAdmissionOptions(DeferInitialProcessing: true)).WaitAsync(watchdog)

        let queued = Assert.Single((await state.Queue.SnapshotAsync().WaitAsync(watchdog)).Items)
        Assert.Equal(id, Assert.IsType[FifoItem.Message](queued.Item).MessageId)
    }

    @Fact
    public async func SessionCatalogUsesLiveContextAndLatestQualifyingJournal() Task {
        let clock = ManualTimeProvider()
        await using let engine = OpenTestEngine(clock: clock)
        using let directory = TestTempDirectory("active-listing")
        let cwd = directory.ChildPath("member-a")
        let other = directory.ChildPath("member-b")
        await using let first = engine.OpenSession(CancellationToken.None, publicId: "first", cwd: cwd)
        clock.Advance(TimeSpan.FromSeconds(1))
        await using let second = engine.OpenSession(CancellationToken.None, publicId: "second", cwd: other)
        using let connection = engine.OpenConnection(authenticated: true)
        let empty = await SessionQueryAsync(connection, "session.getLastId", "{}")
        Assert.Equal("{}", empty.GetRawText())
        let found = await SessionQueryAsync(connection, "session.list",
            "{\"filter\":{\"cwd\":\"${JsonEncodedText.Encode(cwd).ToString()}\"}}")
        Assert.Equal("first", Assert.Single(found.GetProperty("sessions").EnumerateArray()).GetProperty("sessionId").GetString())

        first.Route!!.Identity.Name = "named"
        clock.Advance(TimeSpan.FromSeconds(1))
        let _ = await second.Route!!.Events.EmitAsync("second",
            EventEmission("user.message", JsonElement.Parse("{\"content\":\"  example\\t request <reminder>excluded\",\"interactionId\":\"run\"}")), CancellationToken.None)
        let metadata = (await SessionQueryAsync(connection, "session.getMetadata", "{\"sessionId\":\"second\"}")).GetProperty("session")
        Assert.Equal("example request", metadata.GetProperty("summary").GetString())
        Assert.Equal("second", (await SessionQueryAsync(connection, "session.getLastId", "{}")).GetProperty("sessionId").GetString())
        clock.Advance(TimeSpan.FromSeconds(1))
        let _ = await first.Route!!.Events.EmitAsync("first", FixtureEmission("later"), CancellationToken.None)
        Assert.Equal("first", (await SessionQueryAsync(connection, "session.getLastId", "{}")).GetProperty("sessionId").GetString())
    }

    private sealed class CatalogWorkspace(first string, second string) : IResolvedSessionWorkspace, IWorkspaceListingMetadata {
        public func TargetForPath(path string) ExecutionTargetDescriptor -> throw NotSupportedException()

        public func ReadListing(cwd string) (Galaxy.Contracts.LocalSessionListingContext, Galaxy.Contracts.SessionListingWorkspace?) {
            let isFirst = cwd == first
            return (Galaxy.Contracts.LocalSessionListingContext{
                Cwd: cwd, GitRoot: if isFirst { first } else { second },
                Repository: if isFirst { "example/first" } else { "example/second" },
                Branch: if isFirst { "first" } else { "second" }
            }, Galaxy.Contracts.SessionListingWorkspace{Id: "workspace", Name: "Workspace", Implicit: false})
        }
    }

    @Fact
    public async func SessionFiltersFollowTheCurrentPrimaryWorkspaceMember() Task {
        await using let engine = OpenTestEngine(clock: ManualTimeProvider())
        using let directory = TestTempDirectory("catalog-workspace")
        let first = directory.ChildPath("first")
        let second = directory.ChildPath("second")
        await using let session = engine.OpenSession(CancellationToken.None, publicId: "workspace", cwd: first)
        using let connection = engine.OpenConnection(authenticated: true)
        let work = session.Route!!.WorkingDirectory
        work.Workspace.SetOrThrow(CatalogWorkspace(first, second))
        let root = JsonEncodedText.Encode(second).ToString()
        let filter = "{\"filter\":{\"gitRoot\":\"$root\",\"repository\":\"example/second\",\"branch\":\"second\"}}"
        Assert.Empty((await SessionQueryAsync(connection, "session.list", filter)).GetProperty("sessions").EnumerateArray())
        let version = work.Transition(second)
        Assert.True(work.Settle(version, SessionDirectoryContext(second)))
        let entries = (await SessionQueryAsync(connection, "session.list", filter)).GetProperty("sessions").EnumerateArray()
        Assert.Equal(second, Assert.Single(entries).GetProperty("context").GetProperty("cwd").GetString())
        let snapshot = await SessionQueryAsync(connection, "session.metadata.snapshot", "{}", session)
        Assert.Equal("workspace", snapshot.GetProperty("workspace").GetProperty("id").GetString())
    }

    @Fact
    public async func RuntimeOptionPatchSkipsUnchangedEffectsAndRejectsCreateOnlyOptions() Task {
        await using let engine = OpenTestEngine()
        using let connection = engine.OpenConnection(authenticated: true)
        connection.RecordClient(nil, false, true)
        await using let session = engine.OpenSession(CancellationToken.None, publicId: "options", owner: connection)
        let route = session.Route!!
        let effects = List[SessionOptionEffects]()
        route.Settings.OptionEffectsForTest = effect -> effects.Add(effect)
        let path = JsonEncodedText.Encode(route.WorkingDirectory.Context.Cwd).ToString()
        let same = "{\"sessionId\":\"options\",\"workingDirectory\":\"$path\",\"skipCustomInstructions\":true,\"enableCitations\":false}"
        Assert.True((await SessionQueryAsync(connection, SessionOptionsRpc.UpdateMethod, same, session))
            .GetProperty("success").GetBoolean())
        Assert.Empty(effects)
        let change = "{\"sessionId\":\"options\",\"skipCustomInstructions\":false,\"enableCitations\":true}"
        let _ = await SessionQueryAsync(connection, SessionOptionsRpc.UpdateMethod, change, session)
        let _ = await SessionQueryAsync(connection, SessionOptionsRpc.UpdateMethod, change, session)
        Assert.False(route.Settings.SkipCustomInstructions)
        Assert.Equal(SessionOptionEffects.Citations, Assert.Single(effects))

        let replies = Channel.CreateUnbounded[JsonElement]()
        let output = connection.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(replies), UnexpectedWriterFailure)
        try {
            for input in []string{"\"codeIndex\":{}", "\"mcpServersMergeMode\":\"unknown\""} {
                let request = Assert.IsType[Request](JsonRpcClassifier.Classify(Encoding.UTF8.GetBytes(
                    "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session.options.update\",\"params\":{\"sessionId\":\"options\",$input}}")))
                await engine.Requests.Start(connection, request, output).Completion.WaitAsync(watchdog)
                var response = await ReadCreateFrameAsync(replies)
                while !response.TryGetProperty("id", out _) { response = await ReadCreateFrameAsync(replies) }
                Assert.True(response.TryGetProperty("error", out _), response.GetRawText())
                Assert.Equal(-32602, response.GetProperty("error").GetProperty("code").GetInt32())
            }
        } finally {
            let _ = output.Complete()
            await output.Completion.WaitAsync(watchdog)
        }
    }

    @Theory
    @InlineData("[1]")
    @InlineData("[null]")
    @InlineData("[\"relative\"]")
    public async func RuntimeOptionsRejectMalformedDirectoriesOnCreateAndResume(directories string) Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        connection.RecordClient(nil, false, true)
        let valid = "{\"sessionId\":\"directory-validation\",\"availableTools\":[]}"
        let invalid = "{\"sessionId\":\"directory-validation\",\"availableTools\":[],\"additionalDirectories\":$directories}"
        let replies = Channel.CreateUnbounded[JsonElement]()
        let output = connection.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(replies), UnexpectedWriterFailure)
        try {
            for method in []string{"session.create", "session.resume"} {
                let request = Assert.IsType[Request](JsonRpcClassifier.Classify(Encoding.UTF8.GetBytes(
                    "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$method\",\"params\":$invalid}")))
                await engine.Requests.Start(connection, request, output).Completion.WaitAsync(watchdog)
                var response = await ReadCreateFrameAsync(replies)
                while !response.TryGetProperty("id", out _) { response = await ReadCreateFrameAsync(replies) }
                let error = response.GetProperty("error")
                Assert.Equal(-32602, error.GetProperty("code").GetInt32())
                Assert.Contains("additionalDirectories", error.GetProperty("message").GetString())
                if method == "session.create" {
                    Assert.Null(engine.FindSession("directory-validation"))
                    let _ = await CreateAsync(connection, valid)
                } else {
                    Assert.False(engine.FindSession("directory-validation")!!.Route!!.Settings.LiveOptions.ContainsKey("additionalDirectories"))
                }
            }
        } finally {
            let _ = output.Complete()
            await output.Completion.WaitAsync(watchdog)
        }
    }

    @Fact
    public async func RuntimeOptionChangesPublishOrderedModelAndToolEventsAndResumeEffort() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        connection.RecordClient(nil, false, true)
        let _ = await CreateAsync(connection, "{\"sessionId\":\"option-events\",\"availableTools\":[\"view\",\"glob\"]," +
            "\"model\":\"gpt-4o\",\"provider\":{\"type\":\"openai\",\"baseUrl\":\"https://provider.invalid\",\"wireApi\":\"completions\",\"apiKey\":\"test-only\"}}")
        let session = engine.FindSession("option-events")!!
        let route = session.Route!!
        let _ = await SessionQueryAsync(connection, SessionOptionsRpc.UpdateMethod,
            "{\"sessionId\":\"option-events\",\"model\":\"gpt-4.1\",\"availableTools\":[\"glob\"]}", session)
        let _ = await SessionQueryAsync(connection, SessionOptionsRpc.UpdateMethod,
            "{\"sessionId\":\"option-events\",\"reasoningEffort\":\"high\"}", session)
        let changes = route.Events.Read(nil, 30).Concat(route.Events.TailEphemeral())
            .Where(item -> item.Type is "session.model_change" or "session.tools_updated")
            .OrderBy(item -> item.Ordinal).Select(item -> item.Snapshot()).ToArray()
        Assert.Equal([]string{"session.model_change", "session.tools_updated", "session.model_change"},
            changes.Select(change -> change.Type).ToArray())
        Assert.Equal("gpt-4.1", changes[0].Data.GetProperty("newModel").GetString())
        Assert.Equal("high", changes[2].Data.GetProperty("reasoningEffort").GetString())
        let _ = await SessionResume.ResumeAsync(connection, JsonElement.Parse("{\"sessionId\":\"option-events\"}"), CancellationToken.None)
        let resumed = Assert.Single(route.Events.Read(nil, 30).Where(record -> record.Type == "session.resume")).Snapshot()
        Assert.Equal("gpt-4.1", resumed.Data.GetProperty("selectedModel").GetString())
        Assert.Equal("high", resumed.Data.GetProperty("reasoningEffort").GetString())
    }

    @Fact
    public async func WorkingDirectoryUpdateSucceedsWhenContextPublicationFails() Task {
        using let directory = TestTempDirectory("working-directory-publication")
        let cwd = Directory.CreateDirectory(directory.ChildPath("next")).FullName
        let path = JsonEncodedText.Encode(cwd).ToString()
        await using let engine = OpenTestEngine()
        using let connection = engine.OpenConnection(authenticated: true)
        connection.RecordClient(nil, false, true)
        await using let session = engine.OpenSession(CancellationToken.None, publicId: "cwd-publication",
            owner: connection, cwd: directory.Path)
        let route = session.Route!!
        route.Events.BeforeEventCommitForTest = kind -> {
            if kind == "session.context_changed" { throw InvalidOperationException("test publication failure") }
        }
        route.WorkingDirectory.RefreshForTest = (selected, _) -> Task.FromResult(SessionDirectoryContext(selected))
        let result = await SessionQueryAsync(connection, SessionOptionsRpc.UpdateMethod,
            "{\"sessionId\":\"cwd-publication\",\"workingDirectory\":\"$path\"}", session)
        Assert.True(result.GetProperty("success").GetBoolean())
        Assert.Equal(cwd, route.WorkingDirectory.Context.Cwd)
        Assert.False(route.WorkingDirectory.Context.Pending)
    }

    @Fact
    public async func WorkingDirectoryRefreshCannotSettleAfterANewerChange() Task {
        using let directory = TestTempDirectory("live-working-directory")
        let first = Directory.CreateDirectory(directory.ChildPath("first")).FullName
        let second = Directory.CreateDirectory(directory.ChildPath("second")).FullName
        await using let engine = OpenTestEngine()
        using let connection = engine.OpenConnection(authenticated: true)
        connection.RecordClient(nil, false, true)
        await using let session = engine.OpenSession(CancellationToken.None, publicId: "live-cwd",
            owner: connection, cwd: directory.Path)
        let route = session.Route!!
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource[SessionDirectoryContext](TaskCreationOptions.RunContinuationsAsynchronously)
        route.WorkingDirectory.RefreshForTest = (cwd, _) -> {
            if cwd == first {
                entered.SetResult()
                return release.Task
            }
            return Task.FromResult(SessionDirectoryContext(cwd, cwd, "example/second", "github", "github.com", "main"))
        }
        let firstPath = JsonEncodedText.Encode(first).ToString()
        let secondPath = JsonEncodedText.Encode(second).ToString()
        let pending = SessionQueryAsync(connection, SessionOptionsRpc.SetDirectoryMethod,
            "{\"sessionId\":\"live-cwd\",\"workingDirectory\":\"$firstPath\"}", session)
        try {
            await entered.Task.WaitAsync(watchdog)
            let preliminary = await SessionQueryAsync(connection, SessionOptionsRpc.GetDirectoryMethod,
                "{\"sessionId\":\"live-cwd\"}", session)
            Assert.Equal(first, preliminary.GetProperty("cwd").GetString())
            Assert.True(preliminary.GetProperty("pendingGitContext").GetBoolean())
            let _ = await SessionQueryAsync(connection, SessionOptionsRpc.UpdateMethod,
                "{\"sessionId\":\"live-cwd\",\"workingDirectory\":\"$secondPath\"}", session)
        } finally {
            let _ = release.TrySetResult(SessionDirectoryContext(first, first, "example/first", Branch: "stale"))
            let _ = await pending.WaitAsync(watchdog)
        }
        let settled = await SessionQueryAsync(connection, SessionOptionsRpc.GetDirectoryMethod,
            "{\"sessionId\":\"live-cwd\"}", session)
        Assert.Equal(second, settled.GetProperty("cwd").GetString())
        Assert.Equal("example/second", settled.GetProperty("repository").GetString())
        Assert.Equal(2L, route.WorkingDirectory.PersistVersion)
        let changes = route.Events.Read(nil, 20).Where(record -> record.Type == "session.context_changed")
            .Select(record -> record.Snapshot()).ToArray()
        Assert.Equal(3, changes.Length)
        Assert.True(changes[0].Data.GetProperty("pendingGitContext").GetBoolean())
        Assert.Equal(second, changes[1].Data.GetProperty("cwd").GetString())
        Assert.True(changes[1].Data.GetProperty("pendingGitContext").GetBoolean())
        Assert.Equal(second, changes[2].Data.GetProperty("gitRoot").GetString())
        Assert.Equal("main", changes[2].Data.GetProperty("branch").GetString())
        Assert.False(changes[2].Data.TryGetProperty("pendingGitContext", out _))
    }

    @Fact
    public async func SessionHistoryProjectsPublicEventsAndNamesAnInactiveId() Task {
        await using let engine = OpenTestEngine(clock: ManualTimeProvider())
        await using let session = engine.OpenSession(CancellationToken.None, publicId: "listed")
        using let connection = engine.OpenConnection(authenticated: true)
        let _ = await session.Route!!.Events.EmitAsync("listed", FixtureEmission("public"), CancellationToken.None)
        let _ = await session.Route!!.Events.EmitAsync("listed", EventEmission("session.context_message",
            JsonElement.Parse("{\"kind\":\"continuationNudge\",\"role\":\"user\",\"content\":\"internal\",\"source\":\"reasoning-only-continuation\"}")),
            CancellationToken.None)
        Assert.Contains(session.Route!!.Events.Read(nil, 20), record -> record.Type == "session.context_message")
        let reply = await SessionQueryAsync(connection, "session.getMessages", "{\"sessionId\":\"listed\"}")
        let types = reply.GetProperty("events").EnumerateArray().Select(element -> element.GetProperty("type").GetString()).ToArray()
        Assert.Contains("session.info", types)
        Assert.DoesNotContain("session.context_message", types)

        let frames = Channel.CreateUnbounded[JsonElement]()
        let writer = connection.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(frames), UnexpectedWriterFailure)
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(Encoding.UTF8.GetBytes(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session.getMessages\",\"params\":{\"sessionId\":\"inactive\"}}")))
        await engine.Requests.Start(connection, request, writer).Completion.WaitAsync(watchdog)
        let error = (await ReadCreateFrameAsync(frames)).GetProperty("error")
        Assert.Equal(-32603, error.GetProperty("code").GetInt32())
        let message = error.GetProperty("message").GetString()
        Assert.Equal("Session not found: inactive", message)
        Assert.Equal(InterfaceStrings.Format("S02-005", []StringSlot{StringSlot("id", "inactive")}), message)

        connection.RecordClient(nil, false, true)
        for method in []string{"session.getMetadata", "session.getMessages", "session.setForeground"} {
            for malformed in []string{"", "invalid/id"} {
                let invalid = Assert.IsType[Request](JsonRpcClassifier.Classify(Encoding.UTF8.GetBytes(
                    "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"$method\",\"params\":{\"sessionId\":\"$malformed\"}}")))
                await engine.Requests.Start(connection, invalid, writer).Completion.WaitAsync(watchdog)
                let rejected = (await ReadCreateFrameAsync(frames)).GetProperty("error")
                Assert.Equal(-32602, rejected.GetProperty("code").GetInt32())
            }
        }
    }

    @Fact
    public async func ForegroundFollowsTheLastConnectionAndRequiresOptIn() Task {
        await using let engine = OpenTestEngine(clock: ManualTimeProvider())
        await using let one = engine.OpenSession(CancellationToken.None, publicId: "one")
        await using let two = engine.OpenSession(CancellationToken.None, publicId: "two")
        using let first = engine.OpenConnection(authenticated: true)
        using let second = engine.OpenConnection(authenticated: true)
        let refused = await Assert.ThrowsAsync[StructuredRequestException](() ->
            SessionQueryAsync(second, "session.setForeground", "{\"sessionId\":\"two\"}"))
        Assert.Equal(-32020, refused.Error.Code)
        first.RecordClient(nil, false, true)
        second.RecordClient(nil, false, true)
        let _ = first.AttachSession(one)
        let _ = first.AttachSession(two)
        let _ = second.AttachSession(two)
        let _ = await SessionQueryAsync(first, "session.setForeground", "{\"sessionId\":\"one\"}")
        Assert.Equal("one", engine.ForegroundSession)
        let _ = await SessionQueryAsync(second, "session.setForeground", "{\"sessionId\":\"two\"}")
        first.Dispose()
        Assert.Equal("two", engine.ForegroundSession)
        second.Dispose()
        Assert.Null(engine.ForegroundSession)
    }

    @Fact
    public async func MetadataSnapshotUsesLiveTimestampAndParkedWork() Task {
        let clock = ManualTimeProvider()
        await using let engine = OpenTestEngine(clock: clock)
        await using let session = engine.OpenSession(CancellationToken.None, publicId: "fresh", suppressStart: true,
            sessionOptions: JsonElement.Parse("{\"clientName\":\"fixture\"}"), routeMetadata: SessionRouteMetadata(Summary: "summary"))
        using let connection = engine.OpenConnection(authenticated: true)
        let snapshot = await SessionQueryAsync(connection, "session.metadata.snapshot", "{}", session)
        Assert.Equal(clock.GetUtcNow(), snapshot.GetProperty("startTime").GetDateTimeOffset())
        Assert.Equal(snapshot.GetProperty("startTime").GetString(), snapshot.GetProperty("modifiedTime").GetString())
        Assert.False(snapshot.GetProperty("isProcessing").GetBoolean())
        clock.Advance(TimeSpan.FromSeconds(1))
        let state = session.Route!!.QueueAndTurn
        let _ = await state.Admission.SendAsync(JsonElement.Parse("{\"prompt\":\"parked\"}"),
            options: SendAdmissionOptions(DeferInitialProcessing: true)).WaitAsync(watchdog)
        let item = await session.Route!!.Events.EmitAsync("fresh", FixtureEmission("live") with { Ephemeral = true }, CancellationToken.None)
        let parked = await SessionQueryAsync(connection, "session.metadata.snapshot", "{}", session)
        let listed = (await SessionQueryAsync(connection, "session.getMetadata", "{\"sessionId\":\"fresh\"}")).GetProperty("session")
        for field in []string{"sessionId", "summary", "startTime", "clientName", "lastClientName"} {
            Assert.Equal(listed.GetProperty(field).GetString(), parked.GetProperty(field).GetString())
        }
        Assert.Equal(item.Timestamp, parked.GetProperty("modifiedTime").GetString())
        Assert.True(parked.GetProperty("isProcessing").GetBoolean())
        Assert.True((await SessionQueryAsync(connection, "session.metadata.isProcessing", "{}", session)).GetProperty("isProcessing").GetBoolean())
        Assert.Equal("idle", (await SessionQueryAsync(connection, "session.metadata.activity", "{}", session)).GetProperty("state").GetString())
    }

    private sealed class MetadataClock : TimeProvider {
        private let inner ManualTimeProvider = ManualTimeProvider()
        internal let BackoffArmed TaskCompletionSource =
            TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        internal func Advance(delta TimeSpan) -> inner.Advance(delta)
        public override func GetUtcNow() DateTimeOffset -> inner.GetUtcNow()
        public override func GetTimestamp() int64 -> inner.GetTimestamp()
        public override prop TimestampFrequency int64 -> inner.TimestampFrequency

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = inner.CreateTimer(callback, state, dueTime, period)
            if dueTime == TimeSpan.FromSeconds(7) { let _ = BackoffArmed.TrySetResult() }
            return timer
        }
    }

    private sealed class MetadataRunDriver(run Func[CancellationToken, Task[DrainStep]]) : IRunDriver {
        public func RunAsync(work FifoWork, token CancellationToken) Task[DrainStep] -> run(token)
    }

    @Fact
    public async func SessionMetadataActivityFollowsRunToolClientAndRetry() Task {
        let clock = MetadataClock()
        await using let engine = OpenTestEngine(clock: clock)
        await using let session = engine.OpenSession(CancellationToken.None, publicId: "activity")
        using let connection = engine.OpenConnection(authenticated: true)
        let route = session.Route!!
        let turn = route.QueueAndTurn
        using let recorded = route.Events.SubscribeRecorded()
        let modelDelay = ModelStep.Delay(TimeSpan.FromSeconds(1))
        let wire = WireError(429, Dictionary[string, []string]{["retry-after"] = []string{"7"}}, nil)
        let limited = AttemptOutcome.ApiError("api_error", JsonElement.Parse("{}"), nil, nil, false, false, false, nil,
            "provider failed", wire: wire, responseStatus: 429)
        let model = ScriptedModelClient(clock, []ModelScript{
            ModelScript(limited, []ModelStep{modelDelay}), ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let toolStarted = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let allowClient = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let requestOpened = TaskCompletionSource[Guid](TaskCreationOptions.RunContinuationsAsynchronously)
        let advanceToRetry = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let kind = ExternalToolPendingRequest.Kind
        let config = ScriptedModelClient.Config()
        let work = TurnRunWork(config with { RateLimitRetryPolicy = config.RateLimitRetryPolicy with { MaxRetryAfterSeconds = 7.0 } },
            model, ContinuationState(),
            FinishAttempt: async (context TurnAttemptContext, result ModelAttemptResult) -> {
                if result.Outcome is not AttemptOutcome.ApiError { return result }
                let _ = await route.Events.EmitAsync("activity", EventEmission("tool.execution_start",
                    JsonElement.Parse("{\"toolCallId\":\"call-1\",\"toolName\":\"external_fixture\"}")), session.Tasks.Token)
                toolStarted.SetResult()
                await allowClient.Task.WaitAsync(session.Tasks.Token)
                let opening = session.PendingRequests.Open(kind.Name, "call-1", JsonElement.Parse("{}"))
                requestOpened.SetResult(opening.Plan!!.RequestId)
                let _ = await opening.Response.WaitAsync(session.Tasks.Token)
                await advanceToRetry.Task.WaitAsync(session.Tasks.Token)
                let _ = await route.Events.EmitAsync("activity", EventEmission("tool.execution_complete",
                    JsonElement.Parse("{\"toolCallId\":\"call-1\",\"success\":true}")), session.Tasks.Token)
                return result
            })
        turn.Drainer.Driver.SetOrThrow(MetadataRunDriver(async (_ CancellationToken) -> {
            using let run = turn.Cancellation.BeginRun()
            let _ = await route.TurnDriver.RunAsync(work, run)
            return DrainStep.Continue()
        }))
        try {
            await AssertActivityAsync(connection, session, "idle", clock.GetUtcNow())
            clock.Advance(TimeSpan.FromSeconds(1))
            let _ = await turn.Admission.SendAsync(JsonElement.Parse("{\"prompt\":\"run\"}"),
                options: SendAdmissionOptions(DeferInitialProcessing: true)).WaitAsync(watchdog)
            let draining = turn.Drainer.TryDrainAsync()
            let _ = await modelDelay.NextArmingAsync().AsTask().WaitAsync(watchdog)
            await AssertActivityAsync(connection, session, "model", clock.GetUtcNow())
            for method in []string{"session.metadata.isProcessing", "session.metadata.snapshot"} {
                Assert.True((await SessionQueryAsync(connection, method, "{}", session)).GetProperty("isProcessing").GetBoolean())
            }
            clock.Advance(TimeSpan.FromSeconds(1))
            await toolStarted.Task.WaitAsync(watchdog)
            await AssertActivityAsync(connection, session, "tool", clock.GetUtcNow(), "external_fixture")
            clock.Advance(TimeSpan.FromSeconds(1))
            allowClient.SetResult()
            let request = await requestOpened.Task.WaitAsync(watchdog)
            await AssertActivityAsync(connection, session, "client", clock.GetUtcNow())
            Assert.Equal(PendingRequestAnswer.Accepted,
                session.PendingRequests.TryAnswer(kind.AnswerMethod, request, JsonElement.Parse("{\"result\":\"done\"}")))
            clock.Advance(TimeSpan.FromSeconds(1))
            advanceToRetry.SetResult()
            await clock.BackoffArmed.Task.WaitAsync(watchdog)
            await AssertActivityAsync(connection, session, "retry", clock.GetUtcNow())
            clock.Advance(TimeSpan.FromSeconds(7))
            let _ = await draining.WaitAsync(watchdog)
            var observedIdle = false
            while !observedIdle {
                let item = await recorded.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
                if item.Type == "session.idle" { observedIdle = true }
            }
            await AssertActivityAsync(connection, session, "idle", clock.GetUtcNow())
            Assert.False((await SessionQueryAsync(connection, "session.metadata.isProcessing", "{}", session)).GetProperty("isProcessing").GetBoolean())
        } finally {
            let _ = allowClient.TrySetResult()
            let _ = advanceToRetry.TrySetResult()
        }
    }

    private async func AssertActivityAsync(connection ConnectionScope, session SessionScope, state string,
                                         since DateTimeOffset, toolName string? = nil) Task {
        let activity = await SessionQueryAsync(connection, "session.metadata.activity", "{}", session)
        Assert.Equal(state, activity.GetProperty("state").GetString())
        Assert.Equal(since, activity.GetProperty("since").GetDateTimeOffset())
        let hasTool = activity.TryGetProperty("toolName", out let tool)
        Assert.Equal(toolName != nil, hasTool)
        if hasTool { Assert.Equal(toolName, tool.GetString()) }
    }

    private async func SessionQueryAsync(connection ConnectionScope, method string, json string, session SessionScope? = nil) Task[JsonElement] {
        let dispatch = Assert.IsType[NativeResult](connection.Dispatch(method, JsonElement.Parse(json), session, CancellationToken.None))
        return await dispatch.Response.WaitAsync(watchdog)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    public async func ConstructingRoutesStayHiddenAndFailuresRollBack(fail bool, suppressStart bool) Task {
        let host = GatedConstructionHost(fail)
        await using let engine = OpenTestEngine(host)
        using let releaseOnExit = host
        let opening = TestLiveness.RunDedicated[SessionScope](() -> engine.OpenSession(CancellationToken.None,
            publicId: "public", nativeId: "native", allowNativeAlias: true, suppressStart: suppressStart))
        let staged = await host.Constructing.Task.WaitAsync(watchdog)
        let route = staged.Route!!
        using let events = route.Events.SubscribeRecorded()
        using let broadcast = route.Events.SubscribeBroadcast()
        let notices = List[LiveSessionPhase]()
        using let listener = route.Events.Listen(_ -> notices.Add(route.Phase))
        try {
            Assert.Equal(LiveSessionPhase.Constructing, route.Phase)
            Assert.Null(engine.FindSession("public"))
            Assert.Null(engine.Routes.FindByNative("native"))
            Assert.Null(engine.Routes.TryAdmit(route.Key))
            Assert.False(engine.Routes.IsRegistered(route.Key))
            Assert.Empty(route.Events.Tail(1))
            Assert.False(events.Reader.TryRead(out _))
            Assert.False(broadcast.TryRead(out _))
            Assert.Empty(engine.SnapshotSessionsForShutdown())
            if fail {
                let start = SessionStartEventBuilder("public", 1, "galaxy", "0.1.0", "2026-12-22T00:00:00Z")
                let failure = InvalidOperationException("Activation failed.")
                let error = Assert.Throws[InvalidOperationException](() -> route.Events.CommitStart(start, () -> {
                    Assert.Empty(route.Events.Tail(1))
                    Assert.Empty(notices)
                    Assert.False(broadcast.TryRead(out _))
                    throw failure
                }, CancellationToken.None))
                Assert.Same(failure, error)
            }
        } finally {
            host.Release.TrySetResult()
        }

        if fail {
            let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> opening.WaitAsync(watchdog))
            Assert.Equal(LiveSessionPhase.Disposed, route.Phase)
            Assert.Empty(route.Events.Tail(1))
            Assert.Empty(engine.SnapshotSessionsForShutdown())
            await staged.CloseCompletion.WaitAsync(watchdog)
            Assert.False(events.Reader.TryRead(out _))
            Assert.False(broadcast.TryRead(out _))
            Assert.Empty(notices)
            await using let retry = engine.OpenSession(CancellationToken.None, publicId: "public",
                nativeId: "native", allowNativeAlias: true)
            let retryRoute = retry.Route!!
            let _ = Assert.Throws[InvalidOperationException](() -> engine.Routes.Activate(route.Key))
            Assert.Equal(LiveSessionPhase.LiveUnsaved, retryRoute.Phase)
        } else {
            await using let live = await opening.WaitAsync(watchdog)
            Assert.Same(live, engine.FindSession("public"))
            Assert.Equal(LiveSessionPhase.LiveUnsaved, route.Phase)
            await route.Events.DrainAsync().WaitAsync(watchdog)
            if suppressStart {
                Assert.Empty(route.Events.Tail(1))
                Assert.Empty(notices)
            } else {
                let start = Assert.Single(route.Events.Tail(1))
                Assert.Equal("session.start", start.Type)
                Assert.Same(start, await events.Reader.ReadAsync().AsTask().WaitAsync(watchdog))
                Assert.Equal(LiveSessionPhase.LiveUnsaved, Assert.Single(notices))
                Assert.True(broadcast.TryRead(out let offered))
                Assert.Same(start, offered)
            }
            Assert.False(events.Reader.TryRead(out _))
            Assert.False(broadcast.TryRead(out _))
            await live.DisposeAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal(LiveSessionPhase.Disposed, route.Phase)
        }
    }

    @Fact
    public async func DisposingWaitsForStateReadersBeforeReleasingBothIds() Task {
        await using let engine = OpenTestEngine()
        let session = engine.OpenSession(CancellationToken.None, publicId: "public", nativeId: "native", allowNativeAlias: true)
        let rw = session.StateLock
        let queued = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        engine.Routes.OnDisposalWriterQueuedForTest = () -> { queued.TrySetResult() }
        {
            using let owner = LockOwnerScope.Enter()
            using let read = rw.TryAcquireRead()!!
            session.Dispose()
            await queued.Task.WaitAsync(watchdog)
            Assert.False(session.CloseCompletion.IsCompleted)
        }
        await session.CloseCompletion.WaitAsync(watchdog)
        await using let replacement = engine.OpenSession(CancellationToken.None, publicId: "public",
            nativeId: "native", allowNativeAlias: true)
        Assert.Same(replacement, engine.FindSession("public"))
        Assert.Same(replacement, engine.Routes.FindByNative("native")!!.Scope)
    }

    @Fact
    public async func EngineShutdownKeepsProvidersAliveUntilHostPreparationReturns() Task {
        let providerResolved = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let host = GatedConstructionHost(false, (session SessionScope) -> {
            let _ = session.Providers.Resolve(ProviderKey("openai", ProviderKind.OpenAi))
            providerResolved.SetResult()
        })
        await using let engine = OpenTestEngine(host)
        using let releaseOnExit = host
        let opening = TestLiveness.RunDedicated[SessionScope](() -> engine.OpenSession(CancellationToken.None,
            publicId: "public", sessionOptions: providerOptions))
        let staged = await host.Constructing.Task.WaitAsync(watchdog)
        let route = staged.Route!!
        let preparation = route.Lifetime.WaitForDrainAsync(CancellationToken.None)
        let closing = engine.DisposeAsync().AsTask()
        try {
            Assert.True(staged.IsClosing)
            Assert.Null(engine.Routes.TryAdmit(route.Key))
            Assert.False(preparation.IsCompleted)
            Assert.False(staged.CloseCompletion.IsCompleted)
        } finally {
            host.Release.TrySetResult()
        }
        let error = await Assert.ThrowsAsync[ObjectDisposedException](() -> opening.WaitAsync(watchdog))
        Assert.True(providerResolved.Task.IsCompletedSuccessfully)
        Assert.Equal("EngineScope", error.ObjectName)
        await closing.WaitAsync(watchdog)
        Assert.True(preparation.IsCompletedSuccessfully)
        Assert.Equal(LiveSessionPhase.Disposed, route.Phase)
    }

    @Fact
    public async func FailedConstructionDoesNotPostItsStateWriterToTheBlockedCaller() Task {
        let host = GatedConstructionHost(true)
        await using let engine = OpenTestEngine(host)
        using let releaseOnExit = host
        let context = RollbackContext()
        let opening = TestLiveness.RunDedicated[SessionScope](() -> {
            SynchronizationContext.SetSynchronizationContext(context)
            try { return engine.OpenSession(CancellationToken.None, publicId: "public") }
            finally { SynchronizationContext.SetSynchronizationContext(nil) }
        })
        let staged = await host.Constructing.Task.WaitAsync(watchdog)
        await staged.Tasks.RequestDisposal().WaitAsync(watchdog)
        let queued = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        engine.Routes.OnDisposalWriterQueuedForTest = () -> { queued.TrySetResult() }
        {
            using let owner = LockOwnerScope.Enter()
            using let read = staged.StateLock.TryAcquireRead()!!
            host.Release.TrySetResult()
            await queued.Task.WaitAsync(watchdog)
        }
        let first = await Task.WhenAny(opening, context.Posted.Task).WaitAsync(watchdog)
        if first == context.Posted.Task {
            let resume = await context.Posted.Task
            resume()
        }
        Assert.Same(opening, first)
        let error = await Assert.ThrowsAsync[InvalidOperationException](() -> opening.WaitAsync(watchdog))
        Assert.Equal("Host setup failed.", error.Message)
        Assert.True(staged.CloseCompletion.IsCompletedSuccessfully)
    }

    private sealed class RollbackContext : SynchronizationContext {
        internal let Posted TaskCompletionSource[Action] =
            TaskCompletionSource[Action](TaskCreationOptions.RunContinuationsAsynchronously)

        public override func Post(callback SendOrPostCallback, state object?) {
            Posted.SetResult(() -> callback(state))
        }
    }

    @Fact
    public async func FailedConstructionQueuesRollbackOnDefaultScheduler() Task {
        let host = GatedConstructionHost(true)
        await using let engine = OpenTestEngine(host)
        using let releaseOnExit = host
        let schedulers = ConcurrentExclusiveSchedulerPair(TaskScheduler.Default, 2)
        let opening = Task.Factory.StartNew[SessionScope](
            () -> engine.OpenSession(CancellationToken.None, publicId: "public"),
            CancellationToken.None, TaskCreationOptions.DenyChildAttach, schedulers.ConcurrentScheduler)
        let staged = await host.Constructing.Task.WaitAsync(watchdog)
        await staged.Tasks.RequestDisposal().WaitAsync(watchdog)
        let finalizerScheduler = TaskCompletionSource[TaskScheduler](TaskCreationOptions.RunContinuationsAsynchronously)
        engine.Routes.OnDisposalWriterQueuedForTest = () -> { finalizerScheduler.TrySetResult(TaskScheduler.Current) }
        try {
            using let owner = LockOwnerScope.Enter()
            using let read = staged.StateLock.TryAcquireRead()!!
            host.Release.TrySetResult()
            Assert.Same(TaskScheduler.Default, await finalizerScheduler.Task.WaitAsync(watchdog))
        } finally {
            host.Release.TrySetResult()
            schedulers.Complete()
        }
        let error = await Assert.ThrowsAsync[InvalidOperationException](() -> opening.WaitAsync(watchdog))
        Assert.Equal("Host setup failed.", error.Message)
        Assert.True(staged.CloseCompletion.IsCompletedSuccessfully)
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func ConstructionRejectsAnInheritedLifecycleWriterBeforePreparingHost(aliasCreate bool) Task {
        using let host = GatedConstructionHost(false)
        host.Release.TrySetResult()
        await using let engine = OpenTestEngine(host)
        let lifecycle = engine.Routes.Lifecycle
        let openSession Func[Task[SessionScope]] = () -> Task.FromResult(engine.OpenSession(CancellationToken.None,
            publicId: "public", nativeId: "native", allowNativeAlias: true))
        let pending = if aliasCreate {
            lifecycle.RunCreateAsync[SessionScope]("request", op -> {
                op.Alias("public")
                return openSession()
            }, CancellationToken.None)
        } else {
            lifecycle.RunSessionAsync[SessionScope]("public", false, false, _ -> openSession(), CancellationToken.None)
        }
        let error = await Assert.ThrowsAsync[InvalidOperationException](() -> pending.WaitAsync(watchdog))
        Assert.Equal("Cannot construct a session inside its lifecycle operation.", error.Message)
        Assert.False(host.Constructing.Task.IsCompleted)
        Assert.Empty(engine.SnapshotSessionsForShutdown())
        await using let retry = await openSession()
        Assert.Same(retry, engine.FindSession("public"))
        Assert.Same(retry, engine.Routes.FindByNative("native")!!.Scope)
    }

    @Fact
    public async func FailedConstructionKeepsBothIdsAndProvidersUntilOwnedWorkDrains() Task {
        let host = GatedConstructionHost(true)
        await using let engine = OpenTestEngine(host)
        using let releaseOnExit = host
        let opening = TestLiveness.RunDedicated[SessionScope](() -> engine.OpenSession(CancellationToken.None,
            publicId: "public", nativeId: "native", allowNativeAlias: true, sessionOptions: providerOptions))
        let staged = await host.Constructing.Task.WaitAsync(watchdog)
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let canceling = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let acquiredLifecycle = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let finish = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let stop = CancellationTokenSource()
        let _ = staged.Tasks.Spawn(async (token) -> {
            using let registration = token.Register(() -> canceling.SetResult())
            started.SetResult()
            await canceling.Task
            {
                using let owner = LockOwnerScope.Enter()
                using let pin = engine.Routes.Lifecycle.PinSession(staged.PublicId)
                using let write = await pin.Locks.Lifecycle.AcquireWriteAsync("staged cleanup", stop.Token)
            }
            acquiredLifecycle.SetResult()
            await finish.Task
        })
        try {
            await started.Task.WaitAsync(watchdog)
            host.Release.TrySetResult()
            await acquiredLifecycle.Task.WaitAsync(watchdog)
            Assert.False(opening.IsCompleted)
            Assert.Null(engine.FindSession("public"))
            Assert.Null(engine.Routes.FindByNative("native"))
            let _ = staged.Providers.Resolve(ProviderKey("openai", ProviderKind.OpenAi))
            let _ = Assert.Throws[InvalidOperationException](() -> engine.OpenSession(CancellationToken.None,
                publicId: "public", nativeId: "other", allowNativeAlias: true))
            let _ = Assert.Throws[InvalidOperationException](() -> engine.OpenSession(CancellationToken.None,
                publicId: "other", nativeId: "native", allowNativeAlias: true))
        } finally {
            host.Release.TrySetResult()
            stop.Cancel()
            finish.TrySetResult()
        }
        let error = await Assert.ThrowsAsync[InvalidOperationException](() -> opening.WaitAsync(watchdog))
        Assert.Equal("Host setup failed.", error.Message)
        Assert.True(staged.CloseCompletion.IsCompletedSuccessfully)
        await using let retry = engine.OpenSession(CancellationToken.None, publicId: "public",
            nativeId: "native", allowNativeAlias: true)
        Assert.Same(retry, engine.Routes.FindByNative("native")!!.Scope)
    }

    @Fact
    public async func EngineDisposalDestroysSessionStillInHostPreparation() Task {
        let host = GatedConstructionHost(false)
        await using let engine = OpenTestEngine(host)
        using let releaseOnExit = host
        using let connection = engine.OpenConnection(authenticated: true)
        let creating = Task.Run(() -> CreateAsync(connection, "{\"sessionId\":\"dispose-create\",\"availableTools\":[]}"))
        let joined = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var disposal Task
        try {
            let staged = await host.Constructing.Task.WaitAsync(watchdog)
            staged.WorkerJoinReachedForTest = joined
            disposal = engine.DisposeAsync().AsTask()
            await joined.Task.WaitAsync(watchdog)
            Assert.Equal(LiveSessionPhase.Constructing, staged.Route!!.Phase)
            Assert.Equal(0, host.DestroyCount)
        } finally {
            host.Release.TrySetResult()
        }
        let _ = await Assert.ThrowsAsync[ObjectDisposedException](() -> creating.WaitAsync(watchdog))
        await disposal.WaitAsync(watchdog)
        let session = await host.Constructing.Task.WaitAsync(watchdog)
        Assert.Equal(LiveSessionPhase.Disposed, session.Route!!.Phase)
        Assert.Equal(1, host.DestroyCount)
    }

    @Fact
    public async func FailedConstructionRunsAllCloseHooksAndReleasesBothIdsDespiteFaults() Task {
        let host = FaultingRollbackHost()
        await using let engine = OpenTestEngine(host)
        let opening = TestLiveness.RunDedicated[SessionScope](() -> engine.OpenSession(CancellationToken.None,
            publicId: "public", nativeId: "native", allowNativeAlias: true))
        let error = await Assert.ThrowsAsync[AggregateException](() -> opening.WaitAsync(watchdog))
        Assert.Equal[string]([]string{"Host preparation failed.", "Host destroy failed."},
            error.InnerExceptions.Select(failure -> failure.Message))
        Assert.Equal[string]([]string{"destroy", "cleanup", "finalize"}, host.Hooks)

        await using let retry = engine.OpenSession(CancellationToken.None,
            publicId: "public", nativeId: "native", allowNativeAlias: true)
        Assert.Same(retry, engine.FindSession("public"))
        Assert.Same(retry, engine.Routes.FindByNative("native")!!.Scope)
    }

    @Fact
    public async func SessionCreatedHookFailureDestroysTheActivatedSession() Task {
        let host = FaultingRollbackHost(failOnCreated: true)
        await using let engine = OpenTestEngine(host)
        using let connection = engine.OpenConnection(authenticated: true)
        let replies = Channel.CreateUnbounded[JsonElement]()
        let output = connection.StartWriter(NdjsonCodec(Pipe().Reader), CaptureFrames(replies), UnexpectedWriterFailure)
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(CreateRequest("created-hook-fault")))
        await engine.Requests.Start(connection, request, output).Completion.WaitAsync(watchdog)
        let error = (await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)).GetProperty("error")
        Assert.Equal(-32603, error.GetProperty("code").GetInt32())
        Assert.Equal("Request session.create failed with message: SessionCreated failed.", error.GetProperty("message").GetString())
        let staged = Assert.IsType[SessionScope](host.Staged)
        Assert.True(staged.CloseCompletion.IsCompletedSuccessfully)
        Assert.Equal(LiveSessionPhase.Disposed, staged.Route!!.Phase)
        Assert.Equal[string]([]string{"destroy", "cleanup", "finalize"}, host.Hooks)
        Assert.Null(engine.FindSession(staged.PublicId))
        lock engine.SessionGate { Assert.Empty(staged.Attachments.Snapshot()) }
        Assert.False(replies.Reader.TryRead(out _))
    }

    private sealed class FaultingRollbackHost(failOnCreated bool = false) : SessionHost, IHostProtocolEngine {
        internal let Hooks List[string] = List[string]()
        internal prop Staged SessionScope? { get; private set; }

        public prop FeatureId string -> "rollback-hooks-test"
        public func CreateSessionHost() SessionHost -> this
        internal override func CreateSession(connection ConnectionScope, settings SessionCreatePlan,
                                             operation SessionConstructionOperation, token CancellationToken) SessionScope ->
            SessionCreate.Construct(connection, settings, operation, token)

        internal override func PrepareSessionRoute(session SessionScope) {
            if failOnCreated || Staged != nil { return }
            Staged = session
            throw InvalidOperationException("Host preparation failed.")
        }

        internal override func SessionCreated(session SessionScope) {
            if !failOnCreated || Staged != nil { return }
            Assert.Equal(LiveSessionPhase.LiveUnsaved, session.Route!!.Phase)
            Staged = session
            throw InvalidOperationException("SessionCreated failed.")
        }

        internal override func DestroySessionAsync(session SessionScope, token CancellationToken) Task {
            Hooks.Add("destroy")
            if failOnCreated { return Task.CompletedTask }
            throw InvalidOperationException("Host destroy failed.")
        }

        internal override func CleanupSessionAsync(session SessionScope) Task {
            if session != Staged { return Task.CompletedTask }
            Hooks.Add("cleanup")
            if failOnCreated { return Task.CompletedTask }
            return Task.FromException(InvalidOperationException("Host cleanup failed."))
        }

        internal override func FinalizeSessionCloseAsync(session SessionScope) Task {
            if session == Staged { Hooks.Add("finalize") }
            return Task.CompletedTask
        }
    }

    @Fact
    public async func HostCannotEmitASecondRootStart() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        await using let session = engine.OpenSession(CancellationToken.None, publicId: "start-once")
        let core = session.Route!!.Events
        let original = Assert.Single(core.Tail(2))
        let projection = core.ReadConversation()
        let args = JsonSerializer.SerializeToElement(Dictionary[string, object]{
            ["sessionId"] = "start-once",
            ["eventType"] = "session.start",
            ["data"] = SessionStartEventBuilder("start-once", 1, "galaxy", "0.1.0", "2026-12-22T00:00:00Z")
                .WithSelectedModel("spoof").BuildRawData()
        })
        let error = await Assert.ThrowsAsync[StructuredRequestException](
            () -> session.InvokeHostEffectAsync("emit_event", args, CancellationToken.None))
        Assert.Equal(RequestErrorCode.InvalidParams, error.Error.Code)
        Assert.Contains("reserved for lifecycle activation", error.Error.Message)
        Assert.Same(original, Assert.Single(core.Tail(2)))
        Assert.Same(projection, core.ReadConversation())
    }

    private sealed class GatedConstructionHost(fail bool, afterRelease Action[SessionScope]? = nil,
                                               afterOpen Action[SessionScope]? = nil)
        : SessionHost, IHostProtocolEngine, IDisposable {
        internal let Constructing TaskCompletionSource[SessionScope] =
            TaskCompletionSource[SessionScope](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Release TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal prop DestroyCount int32 { get; private set; }
        public prop FeatureId string -> "construction-test"
        public func CreateSessionHost() SessionHost -> this
        public func Dispose() { Release.TrySetResult() }

        internal override func CreateSession(connection ConnectionScope, settings SessionCreatePlan,
                                             operation SessionConstructionOperation, token CancellationToken) SessionScope {
            let session = SessionCreate.Construct(connection, settings, operation, token)
            afterOpen?.Invoke(session)
            return session
        }

        internal override func PrepareSessionRoute(session SessionScope) {
            if !Constructing.TrySetResult(session) { return }
            Release.Task.GetAwaiter().GetResult()
            afterRelease?.Invoke(session)
            if fail { throw InvalidOperationException("Host setup failed.") }
        }

        internal override func DestroySessionAsync(session SessionScope, token CancellationToken) Task {
            DestroyCount++
            return base.DestroySessionAsync(session, token)
        }
    }

    @Fact
    public func StateGroupsMarkDurabilityAndCredentialsRejectSerialization() {
        let fields = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic
        let groups = typeof(LiveSession).GetFields(fields)
            .Where(field -> field.IsDefined(typeof(SessionStateGroupAttribute), false)).ToArray()
        Assert.Equal(16, groups.Length)
        for group in groups {
            Assert.False(String.IsNullOrEmpty(group.GetCustomAttribute[SessionStateGroupAttribute]().Owner))
        }

        let marker = typeof(ProviderCredential)
        let credentials = typeof(ProviderConfiguration).GetFields(fields)
            .Where(field -> field.FieldType == marker || field.FieldType.GetElementType() == marker).ToArray()
        Assert.NotEmpty(credentials)
        using let engine = OpenTestEngine()
        let options = JsonElement.Parse("{\"model\":\"gpt-4o\",\"provider\":{\"type\":\"openai\",\"baseUrl\":\"https://provider.invalid\",\"wireApi\":\"completions\",\"apiKey\":\"test-only\",\"headers\":{\"X-Private\":\"test-header\"}}}")
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options)
        let configuration = session.Route!!.Model.Providers.Resolve(ProviderKey("openai", ProviderKind.OpenAi)).Configuration
        let json = JsonSerializerOptions{TypeInfoResolver: DefaultJsonTypeInfoResolver()}
        for field in credentials {
            let value = field.GetValue(configuration)
            Assert.NotNull(value)
            let _ = Assert.Throws[NotSupportedException](() -> JsonSerializer.Serialize(value, field.FieldType, json))
            let _ = Assert.Throws[NotSupportedException](() -> JsonSerializer.Serialize(
                Dictionary[string, object?]{["credential"] = value}, json))
        }
    }

    @Fact
    public func UninstalledSessionServiceIsCompiledOut() {
        using let engine = OpenTestEngine()
        using let session = engine.OpenSession(CancellationToken.None)
        let slots = session.Route!!.Services.Slots
        let key = ScopeKey[object]("test service")
        let absent = slots.Lookup(key)
        Assert.True(absent.IsCompiledOut)
        let _ = Assert.Throws[InvalidOperationException](() -> absent.Provider)
        let service = Object()
        slots.Get(key).SetOrThrow(service)
        Assert.Same(service, slots.Lookup(key).Provider)
    }

    @Fact
    public func CreateAndDeleteUseExactSessionIdErrors() {
        for id in []string{"a/b", ".", "..", "café"} {
            let args = JsonElement.Parse("{\"sessionId\":\"$id\"}")
            let error = Assert.Throws[StructuredRequestException](() -> SessionId.ForCreate(args))
            let slots = []StringSlot{StringSlot("id", id)}
            let text = InterfaceStrings.Format("S04-001", slots)
            Assert.Equal("Rejected session.create request with invalid sessionId: $id", text)
            Assert.Equal(-32602, error.Error.Code)
            Assert.Equal(text, error.Error.Message)
            Assert.Equal(text, InterfaceStrings.Format("SX-007", slots))
        }
        let failure = SessionId.ValidateDelete("")!!
        Assert.False(failure.success)
        Assert.Equal("Invalid sessionId", failure.error)
    }

    @Theory
    @InlineData("{}")
    @InlineData("{\"sessionId\":null}")
    @InlineData("{\"sessionId\":\"\"}")
    public func AbsentCreateIdsMintLowercaseUuidV4(body string) {
        let id = SessionId.ForCreate(JsonElement.Parse(body))
        Assert.Equal(36, id.Length)
        Assert.Equal(id.ToLowerInvariant(), id)
        Assert.Equal('4', id[14])
        Assert.Contains(id[19], "89ab")
        Assert.True(Guid.TryParseExact(id, "D", out _))
    }

    @Fact
    public async func RoutingRefusesReuseUntilTeardownAndFencesStaleActions() Task {
        await using let engine = OpenTestEngine()
        let routes = engine.Routes
        let first = engine.OpenSession(CancellationToken.None, publicId: "Public", nativeId: "native", allowNativeAlias: true)
        let original = first.Route!!.Key
        using let distinct = engine.OpenSession(CancellationToken.None, publicId: "public")
        Assert.Same(first, routes.FindByNative("native")!!.Scope)
        let _ = Assert.Throws[InvalidOperationException](() -> engine.OpenSession(
            CancellationToken.None, publicId: "another", nativeId: "native", allowNativeAlias: true))
        let _ = Assert.Throws[InvalidOperationException](() -> engine.OpenSession(CancellationToken.None, publicId: "native"))
        let _ = Assert.Throws[ArgumentException]("nativeId", () -> engine.OpenSession(
            CancellationToken.None, publicId: "root", nativeId: "wrong"))

        Assert.True(routes.TryReplace(original, SessionRouteMetadata(Summary: "new summary")))
        Assert.Equal(original, routes.Find("Public")!!.Key)
        Assert.Equal("new summary", routes.Find("Public")!!.Metadata.Summary)
        {
            using let connection = engine.OpenConnection()
            using let attachment = connection.AttachSession(first)
            Assert.Equal(original, routes.Find("Public")!!.Key)
        }
        let hold = routes.TryAdmit(original)!!
        let disposal = first.DisposeAsync().AsTask()
        try {
            Assert.False(disposal.IsCompleted)
            Assert.Null(engine.FindSession("Public"))
            let _ = Assert.Throws[InvalidOperationException](() -> engine.OpenSession(CancellationToken.None, publicId: "Public"))
        } finally {
            hold.Dispose()
        }
        await disposal.WaitAsync(TimeSpan.FromSeconds(15))
        using let replacement = engine.OpenSession(CancellationToken.None, publicId: "Public")
        Assert.True(replacement.Route!!.Key.Generation > distinct.Route!!.Key.Generation)
        await routes.CompleteDisposalAsync(original)
        Assert.Equal(SessionRetirement.Stale, routes.TryBeginRetirement(original, out _))
        Assert.False(routes.TryReplace(original, SessionRouteMetadata(Summary: "stale")))
        Assert.Same(replacement, engine.FindSession("Public"))
    }

    private class CancelOnOpenClock : TimeProvider {
        internal var Caller CancellationTokenSource? = nil

        public override func GetUtcNow() DateTimeOffset {
            Caller?.Cancel()
            return DateTimeOffset.UnixEpoch
        }
    }

    @Fact
    public async func CancelDuringStartStagingDoesNotActivateOrPublish() Task {
        let host = GatedConstructionHost(false)
        let clock = CancelOnOpenClock()
        await using let engine = OpenTestEngine(host, clock)
        using let releaseOnExit = host
        using let caller = CancellationTokenSource()
        let opening = TestLiveness.RunDedicated[SessionScope](() -> engine.OpenSession(caller.Token,
            publicId: "public", nativeId: "native", allowNativeAlias: true))
        let staged = await host.Constructing.Task.WaitAsync(watchdog)
        let route = staged.Route!!
        using let events = route.Events.SubscribeRecorded()
        using let broadcast = route.Events.SubscribeBroadcast()
        let notices = List[LiveSessionPhase]()
        using let listener = route.Events.Listen(_ -> notices.Add(route.Phase))
        try {
            clock.Caller = caller
        } finally {
            host.Release.TrySetResult()
        }
        let error = await Assert.ThrowsAsync[OperationCanceledException](() -> opening.WaitAsync(watchdog))
        Assert.Equal(caller.Token, error.CancellationToken)
        Assert.Equal(LiveSessionPhase.Disposed, route.Phase)
        Assert.Empty(route.Events.Tail(1))
        Assert.Empty(notices)
        Assert.False(events.Reader.TryRead(out _))
        Assert.False(broadcast.TryRead(out _))
        await using let retry = engine.OpenSession(CancellationToken.None, publicId: "public", nativeId: "native", allowNativeAlias: true)
        Assert.Same(retry, engine.Routes.FindByNative("native")!!.Scope)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func CanceledOpenDoesNotReserveEitherId(preCanceled bool) {
        let clock = CancelOnOpenClock()
        using let engine = OpenTestEngine(clock: clock)
        using let caller = CancellationTokenSource()
        if preCanceled { caller.Cancel() } else { clock.Caller = caller }

        let failure = Assert.Throws[OperationCanceledException](() -> engine.OpenSession(caller.Token,
            publicId: "public", nativeId: "native", allowNativeAlias: true))
        Assert.Equal(caller.Token, failure.CancellationToken)
        Assert.Empty(engine.SnapshotSessionsForShutdown())
        using let retry = engine.OpenSession(CancellationToken.None,
            publicId: "public", nativeId: "native", allowNativeAlias: true)
        Assert.Same(retry, engine.FindSession("public"))
        Assert.Same(retry, engine.Routes.FindByNative("native")!!.Scope)
    }

    @Fact
    public async func RetirementRefusesReferencesAndAdmissionsWithoutSealing() Task {
        await using let engine = OpenTestEngine()
        await using let session = engine.OpenSession(CancellationToken.None)
        let routes = engine.Routes
        let key = session.Route!!.Key
        for retain in []bool{false, true} {
            using let reference = routes.TryReference(key, retain)!!
            Assert.Equal(SessionRetirement.Referenced, routes.TryBeginRetirement(key, out _))
        }
        var pending Task?
        {
            using let admission = routes.TryAdmit(key)!!
            Assert.Equal(SessionRetirement.AdmissionBusy, routes.TryBeginRetirement(key, out pending))
            Assert.False(pending!!.IsCompleted)
            using let later = routes.TryAdmit(key)
            Assert.NotNull(later)
        }
        await pending!!.WaitAsync(TimeSpan.FromSeconds(15))
        Assert.Equal(SessionRetirement.Started, routes.TryBeginRetirement(key, out _))
        Assert.Null(routes.TryAdmit(key))
    }

    @Fact
    public async func SessionWriteReentryFailsAtOnceAndAnotherFlowTimesOutAtThirtySeconds() Task {
        let clock = ManualTimeProvider()
        await using let engine = OpenTestEngine(clock: clock)
        await using let session = engine.OpenSession(CancellationToken.None)
        let rw = session.StateLock
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let holder = HoldWriteAsync(rw, release.Task)
        try {
            using let owner = LockOwnerScope.Enter()
            let pending = rw.AcquireWriteAsync("second-operation")
            clock.Advance(TimeSpan.FromMilliseconds(29_999))
            Assert.False(pending.IsCompleted)
            clock.Advance(TimeSpan.FromMilliseconds(1))
            let timeout = await Assert.ThrowsAsync[TimeoutException](() -> pending)
            Assert.Contains("stuck-operation", timeout.Message)
        } finally {
            release.SetResult()
            await holder
        }
    }

    private async func HoldWriteAsync(rw RecursiveReadWriteLock, release Task) Task {
        using let owner = LockOwnerScope.Enter()
        using let write = rw.TryAcquireWrite("stuck-operation")!!
        let _ = Assert.Throws[LockRecursionException](() -> rw.TryAcquireWrite("re-entry"))
        await release
    }

    @Fact
    public async func CreateAliasStaysLockedUntilCountedNestedResumeFinishes() Task {
        let table = SessionLifecycleTable(TimeProvider.System)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var nested Task[bool]? = nil
        let outer = table.RunCreateAsync[bool]("request", op -> {
            op.Alias("canonical")
            nested = op.ResumeNestedAsync[bool](async (_) -> {
                await release.Task
                return true
            }, CancellationToken.None)
            return Task.FromResult(true)
        }, CancellationToken.None)
        let next = table.RunSessionAsync[bool]("canonical", false, false, _ -> Task.FromResult(true), CancellationToken.None)
        try {
            Assert.NotNull(nested)
            Assert.False(outer.IsCompleted)
            Assert.False(next.IsCompleted)
        } finally {
            release.SetResult()
            let _ = await Task.WhenAll(outer, next, nested!!).WaitAsync(TimeSpan.FromSeconds(15))
        }
    }
}
