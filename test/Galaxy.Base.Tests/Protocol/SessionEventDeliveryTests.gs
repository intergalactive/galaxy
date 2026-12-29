package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import System
import System.Linq
import System.Runtime.CompilerServices
import System.Text
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class SessionEventDeliveryTests {
    private let watchdog TimeSpan = TimeSpan.FromSeconds(15)

    @Fact
    public async func WireGoldenAndEightRecipientFanoutEncodeOnce() Task {
        await using let engine = Open()
        await using let session = engine.OpenSession(CancellationToken.None, publicId: "wire", suppressStart: true)
        let encoded = Counter()
        session.EventDelivery.OnEncodeForTest = encoded.Increment
        let connections = Enumerable.Range(0, 8).Select(_ -> engine.OpenConnection()).ToArray()
        try {
            let peers = connections.Select(connection -> Capture(connection)).ToArray()
            for connection in connections { let _ = connection.AttachSession(session) }
            let id = "088f4191-14d0-4093-a980-d1cbe5049afd"
            let timestamp = "2026-12-23T00:00:00.000Z"
            let _ = await session.Route!!.Events.EmitAsync(session.PublicId,
                EventEmission("session.info", JsonElement.Parse("{\"infoType\":\"notification\",\"message\":\"m\"}"), Ephemeral: false, Id: id, Timestamp: timestamp),
                CancellationToken.None)
            let golden = "{\"jsonrpc\":\"2.0\",\"method\":\"session.event\",\"params\":{\"sessionId\":\"wire\",\"event\":" +
                "{\"type\":\"session.info\",\"data\":{\"infoType\":\"notification\",\"message\":\"m\"},\"id\":\"$id\",\"timestamp\":\"$timestamp\",\"parentId\":null}}}"
            for peer in peers {
                let frame = await Next(peer)
                Assert.Equal(golden, Encoding.UTF8.GetString(frame.Span))
            }
            Assert.Equal(1, encoded.Value)
        } finally {
            for connection in connections { connection.Dispose() }
        }
    }

    @Fact
    public async func LiveDeliveryPreservesPublicOpaqueNamesAndStripsPrivateOnes() Task {
        await using let engine = Open()
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        using let _ = connection.AttachSession(session)
        using let lease = engine.Process.Redaction.Register("fixture-secret")
        let _ = await Emit(session, "session.info", "{\"infoType\":\"notification\",\"message\":\"opaque\"," +
            "\"public\\udC00\":\"fixture-secret\"," +
            "\"\\u005f_galaxy\\uDFFF\":1,\"__galaxyInternal\":2,\"nested\":{\"__galaxyCaller\":3}}")
        let _ = await Emit(session, "fixture.done")

        let delivered = await NextEvent(frames)
        Assert.Equal("session.info", delivered.GetProperty("type").GetString())
        Assert.Equal("{\"infoType\":\"notification\",\"message\":\"opaque\",\"public\\udC00\":\"******\",\"nested\":{\"__galaxyCaller\":3}}",
            delivered.GetProperty("data").GetRawText())
    }

    @Fact
    public async func SessionCredentialStaysRedactedUntilEventDeliveryDrains() Task {
        await using let engine = Open(ManualTimeProvider())
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        let canary = "provider-key-lifetime-canary"
        let options = JsonElement.Parse("{\"model\":\"canary-model\",\"provider\":" +
            "{\"baseUrl\":\"https://provider.invalid\",\"apiKey\":\"$canary\"}}")
        let redaction = engine.Process.Redaction
        let session = engine.OpenSession(CancellationToken.None, settingsOptions: options, sessionOptions: options,
            suppressStart: true)
        let route = session.Route!!
        using let _ = connection.AttachSession(session)
        Assert.True(redaction.HasRegisteredMatch(canary))

        let selection = HoldPoint()
        let draining = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let removing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        session.EventDelivery.BeforeSelectionForTest = selection.Hold
        session.EventDelivery.AfterDrainQueuedForTest = () -> { let _ = draining.TrySetResult() }
        engine.Routes.OnDisposalWriterQueuedForTest = () -> { let _ = removing.TrySetResult() }
        let record = await Emit(session, "fixture.held").WaitAsync(watchdog)
        await record.Publication.WaitAsync(watchdog)
        var disposal Task? = nil
        {
            // A state reader keeps the route from being removed after delivery drains.
            using let owner = LockOwnerScope.Enter()
            using let read = session.StateLock.TryAcquireRead()!!
            try {
                await selection.Entered.Task.WaitAsync(watchdog)
                disposal = session.DisposeAsync(engine.Clock).AsTask()
                // Tasks have drained, and the close waits for the held publication to reach the subscriber.
                await draining.Task.WaitAsync(watchdog)
                Assert.False(disposal.IsCompleted)
                Assert.True(redaction.HasRegisteredMatch(canary))
                Assert.DoesNotContain(canary, redaction.RedactLogText("echo: $canary"))
            } finally { selection.Resume() }
            await removing.Task.WaitAsync(watchdog)
            Assert.Equal("fixture.held", (await NextEvent(frames)).GetProperty("type").GetString())
            Assert.False(disposal.IsCompleted)
            Assert.True(redaction.HasRegisteredMatch(canary))
        }
        await disposal.WaitAsync(watchdog)
        Assert.False(engine.Routes.MatchesGeneration(route.Key))
        Assert.False(redaction.HasRegisteredMatch(canary))
    }

    @Fact
    public async func InitialFanoutReleasesRoutingGateAfterThirtyTwoHandoffs() Task {
        await using let engine = Open()
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let connections = Enumerable.Range(0, 33).Select(_ -> engine.OpenConnection()).ToArray()
        let handoffs = Counter()
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        session.EventDelivery.BeforeHandoffForTest = _ -> handoffs.Increment()
        session.EventDelivery.BetweenFanoutBatchesForTest = () -> {
            entered.SetResult()
            Assert.True(release.Task.Wait(watchdog))
        }
        try {
            let peers = connections.Select(connection -> Capture(connection)).ToArray()
            for connection in connections { let _ = connection.AttachSession(session) }
            try {
                let _ = await Emit(session, "fixture.batch")
                await entered.Task.WaitAsync(watchdog)
                Assert.True(Monitor.TryEnter(engine.SessionGate))
                try { Assert.Equal(32, handoffs.Value) }
                finally { Monitor.Exit(engine.SessionGate) }
            } finally { release.SetResult() }
            for peer in peers { Assert.Equal("fixture.batch", (await NextEvent(peer)).GetProperty("type").GetString()) }
            Assert.Equal(33, handoffs.Value)
        } finally {
            for connection in connections { connection.Dispose() }
        }
    }

    @Fact
    public async func LiveAndHistoryResolveReusedAssetIdAtTheCarrierOrdinal() Task {
        await using let engine = Open()
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let asset = "{\"assetId\":\"asset\",\"type\":\"image\",\"mimeType\":\"image/png\",\"byteLength\":1,\"data\":"
        let carrier = "{\"content\":\"look\",\"attachments\":[{\"type\":\"blob\",\"assetId\":\"asset\",\"mimeType\":\"image/png\",\"byteLength\":1}]}"
        let _ = await Emit(session, "session.binary_asset", asset + "\"YQ==\"}")
        let first = await Emit(session, "user.message", carrier)
        let _ = await Emit(session, "session.binary_asset", asset + "\"Yg==\"}")
        let second = await Emit(session, "user.message", carrier)
        let events = session.Route!!.Events
        let history = events.ReadPublicHistory()
        Assert.Equal("YQ==", ReadAttachmentData(events.ExternalizeLive(first)!!.Data))
        Assert.Equal("Yg==", ReadAttachmentData(events.ExternalizeLive(second)!!.Data))
        Assert.Equal("YQ==", ReadAttachmentData(history[0].Data))
        Assert.Equal("Yg==", ReadAttachmentData(history[1].Data))
    }

    private func ReadAttachmentData(data JsonElement) string? ->
        data.GetProperty("attachments")[0].GetProperty("data").GetString()

    @Fact
    public async func LiveToolResultInlinesAssetPastOpaquePrefixSiblings() Task {
        await using let engine = Open()
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        using let _ = connection.AttachSession(session)
        let _ = await Emit(session, "session.binary_asset",
            "{\"assetId\":\"asset\",\"type\":\"image\",\"mimeType\":\"image/png\",\"byteLength\":1,\"data\":\"YQ==\"}")
        let _ = await Emit(session, "tool.execution_complete",
            "{\"toolCallId\":\"call\",\"success\":true,\"result\":{\"content\":\"ok\",\"binaryResultsForLlm\":[{\"assetId\":\"asset\"}],\"bina\\ud800ryResultsForLlm\":[]}," +
            "\"res\\ud800ult\":false}")
        let _ = await Emit(session, "fixture.done")

        let delivered = await NextEvent(frames)
        Assert.Equal("tool.execution_complete", delivered.GetProperty("type").GetString())
        let expected = "{\"toolCallId\":\"call\",\"success\":true,\"result\":{\"content\":\"ok\",\"binaryResultsForLlm\":[{\"mimeType\":\"image/png\",\"data\":\"YQ==\"}]," +
            "\"bina\\ud800ryResultsForLlm\":[]},\"res\\ud800ult\":false}"
        Assert.Equal(expected, delivered.GetProperty("data").GetRawText())
        Assert.Equal(expected, session.Route!!.Events.ReadPublicHistory()[0].Data.GetRawText())
    }

    @Fact
    public async func FiltersStreamingAndExternalizesReferences() Task {
        await using let engine = Open()
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let ext = engine.OpenConnection(extension: true)
        using let ordinary = engine.OpenConnection()
        using let denied = engine.OpenConnection(transport: ConnectionTransport.WebSocket)
        let extFrames = Capture(ext)
        let ordinaryFrames = Capture(ordinary)
        let deniedFrames = Capture(denied)
        using let _ = ext.AttachSession(session)
        using let _ = ordinary.AttachSession(session, includeSubAgentStreamingEvents: false)
        using let _ = denied.AttachSession(session)
        let _ = await Emit(session, "assistant.message_delta", "{}", ephemeral: true)
        let _ = await Emit(session, "assistant.reasoning_delta", "{}", ephemeral: true, agentId: "child")
        let _ = await Emit(session, "skill.invoked", "{\"name\":\"s\",\"content\":\"body\"}")
        let _ = await Emit(session, "skill.invoked_ref", "{\"name\":\"s\",\"contentLength\":4,\"contentId\":\"invalid\"}")
        let id = "sha256:230d8358dc8e8890b4c58deeb62912ee2f20357ae92a5cc861b98e68fe31acb5"
        let _ = await Emit(session, "skill.invoked_ref", "{\"name\":\"s\",\"contentLength\":4,\"contentId\":\"$id\"}")
        let _ = await Emit(session, "session.binary_asset",
            "{\"assetId\":\"asset\",\"type\":\"image\",\"mimeType\":\"image/png\",\"byteLength\":1,\"data\":\"YQ==\"}")
        let _ = await Emit(session, "user.message",
            "{\"content\":\"look\",\"attachments\":[{\"type\":\"blob\",\"assetId\":\"asset\",\"mimeType\":\"image/png\",\"byteLength\":1}]}")
        let _ = await Emit(session, "fixture.done")
        let delta = await NextEvent(ordinaryFrames)
        Assert.Equal("assistant.message_delta", delta.GetProperty("type").GetString())
        Assert.True(delta.GetProperty("ephemeral").GetBoolean())
        let child = await NextEvent(extFrames)
        Assert.Equal("assistant.reasoning_delta", child.GetProperty("type").GetString())
        Assert.Equal("child", child.GetProperty("agentId").GetString())
        for frames in []ChannelReader[ReadOnlyMemory[uint8]]{ordinaryFrames, extFrames} {
            for i in 0 ... 2 {
                let expanded = await NextEvent(frames)
                Assert.Equal("skill.invoked", expanded.GetProperty("type").GetString())
                let data = expanded.GetProperty("data")
                Assert.Equal("body", data.GetProperty("content").GetString())
                Assert.False(data.TryGetProperty("contentId", out _))
            }
            let carrier = await NextEvent(frames)
            Assert.Equal("user.message", carrier.GetProperty("type").GetString())
            let asset = carrier.GetProperty("data").GetProperty("attachments")[0]
            Assert.Equal("YQ==", asset.GetProperty("data").GetString())
            Assert.False(asset.TryGetProperty("assetId", out _))
            Assert.Equal("fixture.done", (await NextEvent(frames)).GetProperty("type").GetString())
        }
        Assert.False(deniedFrames.TryRead(out _))
    }

    @Fact
    public async func ProvisionalSubscriptionOpensAfterItsOwnResponse() Task {
        await using let engine = Open()
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        using let ready = engine.OpenConnection()
        let readyFrames = Capture(ready)
        let dispatch = RequestDispatch()
        await using let session = engine.OpenSession(CancellationToken.None, owner: connection, dispatch: dispatch)
        using let _ = ready.AttachSession(session)
        let _ = await Emit(session, "fixture.first")
        let _ = await Emit(session, "fixture.second")
        Assert.Equal("fixture.first", (await NextEvent(readyFrames)).GetProperty("type").GetString())
        Assert.Equal("fixture.second", (await NextEvent(readyFrames)).GetProperty("type").GetString())
        await session.Route!!.Events.DrainAsync()
        Assert.False(frames.TryRead(out _))
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(
            ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"method\":\"session.create\",\"id\":1}"))))
        using let message = request.Message
        let other = RequestDispatch()
        await other.CompleteAsync(connection, message, JsonElement.Parse("1"), nil,
            (body, _, _) -> connection.RequestOutput.TryEnqueue(body), CancellationToken.None)
        Assert.Equal(1, JsonElement.Parse((await Next(frames)).Span).GetProperty("result").GetInt32())
        Assert.False(frames.TryRead(out _))
        await dispatch.CompleteAsync(connection, message, JsonElement.Parse("2"), nil,
            (body, notifications, _) -> connection.RequestOutput.TryEnqueueReply(body, nil, notifications), CancellationToken.None)
        Assert.Equal(2, JsonElement.Parse((await Next(frames)).Span).GetProperty("result").GetInt32())
        Assert.Equal("session.start", (await NextEvent(frames)).GetProperty("type").GetString())
        Assert.Equal("fixture.first", (await NextEvent(frames)).GetProperty("type").GetString())
        Assert.Equal("fixture.second", (await NextEvent(frames)).GetProperty("type").GetString())
    }

    @Fact
    public async func DeliveryFailureAfterDrainRejectsCreateBeforeOpeningItsGate() Task {
        await using let engine = Open()
        using let connection = engine.OpenConnection()
        let dispatch = RequestDispatch()
        await using let session = engine.OpenSession(CancellationToken.None, owner: connection, dispatch: dispatch)
        await dispatch.DrainEventGatesAsync(CancellationToken.None).WaitAsync(watchdog)
        let closing = HoldPoint()
        session.EventDelivery.BeforeFailureCloseForTest = closing.Hold
        try {
            lock engine.SessionGate { session.EventDelivery.FailCreateGateLocked() }
            await closing.Entered.Task.WaitAsync(watchdog)
            let request = Assert.IsType[Request](JsonRpcClassifier.Classify(
                ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"method\":\"session.create\",\"id\":1}"))))
            using let message = request.Message
            var reply JsonElement
            await dispatch.CompleteAsync(connection, message, JsonElement.Parse("1"), nil,
                (body, notifications, _) -> {
                    Assert.Null(notifications)
                    reply = JsonElement.Parse(body.Span)
                    return true
                }, CancellationToken.None).WaitAsync(watchdog)
            Assert.Equal(int32(RequestErrorCode.InternalError), reply.GetProperty("error").GetProperty("code").GetInt32())
            Assert.Null(connection.FindOwningAttachment(session))
        } finally {
            closing.Resume()
        }
    }

    @Fact
    public async func ReplacementDoesNotInheritSubscribers() Task {
        await using let engine = Open()
        using let old = engine.OpenConnection()
        using let current = engine.OpenConnection()
        let oldFrames = Capture(old)
        let currentFrames = Capture(current)
        let first = engine.OpenSession(CancellationToken.None, publicId: "same", suppressStart: true)
        using let _ = old.AttachSession(first)
        let _ = await Emit(first, "fixture.old")
        await first.DisposeAsync()
        Assert.Equal("fixture.old", (await NextEvent(oldFrames)).GetProperty("type").GetString())
        await using let replacement = engine.OpenSession(CancellationToken.None, publicId: "same", suppressStart: true)
        using let _ = current.AttachSession(replacement)
        let _ = await Emit(replacement, "fixture.new")
        Assert.Equal("fixture.new", (await NextEvent(currentFrames)).GetProperty("type").GetString())
        Assert.True(old.RequestOutput.Complete())
        await old.RequestOutput.Completion.WaitAsync(watchdog)
        Assert.False(oldFrames.TryRead(out _))
    }

    @Fact
    public async func WriterUnavailableAtDeadlineFailsClosedWithoutSkipping() Task {
        let clock = ManualTimeProvider()
        await using let engine = Open(clock)
        using let ready = engine.OpenConnection()
        let frames = Capture(ready)
        using let stalled = engine.OpenConnection()
        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let _ = ready.AttachSession(session)
        using let _ = stalled.AttachSession(session)
        let _ = await Emit(session, "fixture.blocked")
        Assert.Equal("fixture.blocked", (await NextEvent(frames)).GetProperty("type").GetString())
        let _ = await Emit(session, "fixture.next_on_ready")
        Assert.Equal("fixture.next_on_ready", (await NextEvent(frames)).GetProperty("type").GetString())
        clock.Advance(TimeSpan.FromSeconds(120))
        await session.CloseCompletion.WaitAsync(watchdog)
        Assert.True(session.EventDelivery.HasFailed)
        Assert.Null(engine.FindSession(session.PublicId))
        Assert.True(ready.RequestOutput.Complete())
        await ready.RequestOutput.Completion.WaitAsync(watchdog)
        Assert.False(frames.TryRead(out _))
    }

    @Fact
    public async func CollectedPendingRecipientDoesNotKeepConnectionOrDeadlineAlive() Task {
        let clock = ManualTimeProvider()
        await using let engine = Open(clock)
        using let ready = engine.OpenConnection()
        let frames = Capture(ready)
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let _ = ready.AttachSession(session)
        let (held, id, weak) = AttachWithoutWriter(engine, session)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        try {
            let _ = await Emit(session, "fixture.pending")
            Assert.Equal("fixture.pending", (await NextEvent(frames)).GetProperty("type").GetString())
            let pending = session.EventDelivery.DrainBeforeReplayAsync()
            session.EventDelivery.BeforeSelectionForTest = () -> {
                if entered.TrySetResult() { Assert.True(release.Task.Wait(watchdog)) }
            }
            // A ready frame can arrive before the first fanout finishes. Pause on an
            // internal event so collection happens after that fanout and its deadline arm.
            let _ = await Emit(session, "session.binary_asset",
                "{\"assetId\":\"collection-fence\",\"type\":\"resource\",\"mimeType\":\"text/plain\"," +
                "\"byteLength\":1,\"data\":\"YQ==\"}")
            await entered.Task.WaitAsync(watchdog)
            Assert.False(pending.IsCompleted)
            lock engine.SessionGate {
                // The writerless recipient must hold a pending delivery when it is collected.
                Assert.Equal(1, session.EventDelivery.PendingRecipientsForTest)
                held.Value = nil
                GC.Collect()
                GC.WaitForPendingFinalizers()
                GC.Collect()
                Assert.False(weak.IsAlive)
                Assert.Null(engine.Process.FindConnectionEngine(id))
                clock.Advance(TimeSpan.FromSeconds(120))
            }
        } finally {
            release.SetResult()
            // A failed assertion must not leave a live recipient waiting on the test clock.
            (weak.Target as ConnectionScope)?.Dispose()
        }
        let _ = await Emit(session, "fixture.after_collection")
        Assert.Equal("fixture.after_collection", (await NextEvent(frames)).GetProperty("type").GetString())
        Assert.False(session.EventDelivery.HasFailed)
        session.Dispose()
        await session.CloseCompletion.WaitAsync(watchdog)
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func AttachWithoutWriter(engine EngineScope, session SessionScope) (StrongBox[ConnectionScope?], uint32, WeakReference) {
        let connection = engine.OpenConnection()
        let _ = connection.AttachSession(session, borrowed: true)
        return (StrongBox[ConnectionScope?](connection), connection.ConnectionId, WeakReference(connection))
    }

    @Theory
    @InlineData(119, false)
    @InlineData(120, true)
    public async func WithdrawalUsesTheDeadlineEvenBeforeTheWorkerCanRecheck(seconds int32, expired bool) Task {
        let clock = ManualTimeProvider()
        await using let engine = Open(clock)
        using let ready = engine.OpenConnection()
        let frames = Capture(ready)
        using let stalled = engine.OpenConnection()
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let _ = ready.AttachSession(session)
        using let attachment = stalled.AttachSession(session)
        let _ = await Emit(session, "fixture.pending")
        Assert.Equal("fixture.pending", (await NextEvent(frames)).GetProperty("type").GetString())
        lock engine.SessionGate {
            clock.Advance(TimeSpan.FromSeconds(seconds))
            attachment.Dispose()
            Assert.Equal(expired, session.EventDelivery.HasFailed)
            clock.Advance(TimeSpan.FromSeconds(120 - seconds))
        }
        if expired {
            await session.CloseCompletion.WaitAsync(watchdog)
            Assert.True(session.EventDelivery.HasFailed)
            Assert.Null(engine.FindSession(session.PublicId))
        } else {
            let _ = await Emit(session, "fixture.after_withdrawal")
            Assert.Equal("fixture.after_withdrawal", (await NextEvent(frames)).GetProperty("type").GetString())
            Assert.False(session.EventDelivery.HasFailed)
        }
    }

    @Theory
    @InlineData(119, false, false)
    @InlineData(120, false, true)
    @InlineData(120, true, false)
    public async func WithdrawalBeforeSelectionKeepsItsPublicationDeadline(seconds int32, filtered bool, expired bool) Task {
        let clock = ManualTimeProvider()
        await using let engine = Open(clock)
        using let withdrawing = engine.OpenConnection(extension: filtered)
        using let ready = engine.OpenConnection()
        let frames = Capture(ready)
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let _ = withdrawing.AttachSession(session, borrowed: true)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        session.EventDelivery.BeforeSelectionForTest = () -> {
            let _ = entered.TrySetResult()
            Assert.True(release.Task.Wait(watchdog))
        }
        try {
            let _ = if filtered {
                await Emit(session, "assistant.message_delta", "{\"messageId\":\"fixture\",\"deltaContent\":\"text\"}", true)
            } else { await Emit(session, "fixture.unselected") }
            await entered.Task.WaitAsync(watchdog)
            let _ = ready.AttachSession(session)
            clock.Advance(TimeSpan.FromSeconds(seconds))
            withdrawing.Dispose()
            clock.Advance(TimeSpan.FromSeconds(120 - seconds))
        } finally { release.SetResult() }
        if expired {
            await session.CloseCompletion.WaitAsync(watchdog)
            Assert.True(session.EventDelivery.HasFailed)
        } else {
            let _ = await Emit(session, "fixture.after_withdrawal")
            Assert.Equal("fixture.after_withdrawal", (await NextEvent(frames)).GetProperty("type").GetString())
            Assert.False(session.EventDelivery.HasFailed)
        }
    }

    @Fact
    public async func OldestDeadlineStopsYoungerHandoffsMidBatch() Task {
        let clock = ManualTimeProvider()
        await using let engine = Open(clock)
        using let ready = engine.OpenConnection()
        let frames = Capture(ready)
        using let stalled = engine.OpenConnection()
        using let delayed = engine.OpenConnection()
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let _ = ready.AttachSession(session)
        using let _ = stalled.AttachSession(session)
        let _ = await Emit(session, "fixture.oldest")
        Assert.Equal("fixture.oldest", (await NextEvent(frames)).GetProperty("type").GetString())
        clock.Advance(TimeSpan.FromSeconds(119))
        using let delayedAttachment = delayed.AttachSession(session)
        let _ = await Emit(session, "fixture.first")
        let _ = await Emit(session, "fixture.second")
        Assert.Equal("fixture.first", (await NextEvent(frames)).GetProperty("type").GetString())
        Assert.Equal("fixture.second", (await NextEvent(frames)).GetProperty("type").GetString())
        var attempts = 0
        let delayedFrames = StartMidBatchWriter(session, delayedAttachment, clock, () -> {
            attempts++
            return attempts == 2
        })
        Assert.Equal("fixture.first", (await NextEvent(delayedFrames)).GetProperty("type").GetString())
        await session.CloseCompletion.WaitAsync(watchdog)
        Assert.True(session.EventDelivery.HasFailed)
        Assert.True(delayed.RequestOutput.Complete())
        await delayed.RequestOutput.Completion.WaitAsync(watchdog)
        Assert.False(delayedFrames.TryRead(out _))
    }

    private func StartMidBatchWriter(session SessionScope, target SessionAttachment, clock ManualTimeProvider,
                                    atDeadline Func[bool]) ChannelReader[ReadOnlyMemory[uint8]] {
        lock session.Engine.SessionGate {
            session.EventDelivery.BeforeHandoffForTest = attachment -> {
                if Object.ReferenceEquals(attachment, target) && atDeadline() { clock.Advance(TimeSpan.FromSeconds(1)) }
            }
            return Capture(target.Connection)
        }
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(true, true)
    public async func AdmissionOverflowFencesBlockedSelection(countBytes bool, includePending bool) Task {
        await using let engine = Open(ManualTimeProvider())
        using let ready = engine.OpenConnection()
        let frames = Capture(ready)
        using let stalled = engine.OpenConnection()
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let data = "{\"text\":\"" + String('x', 1_050) + "\"}"
        // Two publications fit even when one has the full wire envelope; three raw payloads do not.
        if countBytes { session.EventDelivery.MaxPendingBytes = 3_000 }
        else { session.EventDelivery.MaxPendingEntries = 2 }

        let unobserved = await Emit(session, "fixture.unobserved", data, true)
        await unobserved.Publication.WaitAsync(watchdog)
        await session.EventDelivery.DrainBeforeReplayAsync().WaitAsync(watchdog)
        using let _ = ready.AttachSession(session)
        using let pendingAttachment = if includePending { stalled.AttachSession(session) } else { nil }
        if includePending {
            let _ = await Emit(session, "fixture.pending", data, true)
            Assert.Equal("fixture.pending", (await NextEvent(frames)).GetProperty("type").GetString())
        }

        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        session.EventDelivery.BeforeSelectionForTest = () -> {
            let _ = entered.TrySetResult()
            release.Task.GetAwaiter().GetResult()
        }
        try {
            let active = await Emit(session, "fixture.selecting", data, true).WaitAsync(watchdog)
            await active.Publication.WaitAsync(watchdog)
            Assert.False(session.EventDelivery.HasFailed)
            await entered.Task.WaitAsync(watchdog)
            if !includePending {
                let queued = await Emit(session, "fixture.queued", data, true).WaitAsync(watchdog)
                await queued.Publication.WaitAsync(watchdog)
            }
            Assert.False(session.EventDelivery.HasFailed)
            let overflow = await Emit(session, "fixture.overflow", data, true).WaitAsync(watchdog)
            await overflow.Publication.WaitAsync(watchdog)
            Assert.True(session.EventDelivery.HasFailed)
            await session.CloseCompletion.WaitAsync(watchdog)
            Assert.Null(engine.FindSession(session.PublicId))
        } finally { release.SetResult() }
        Assert.True(ready.RequestOutput.Complete())
        await ready.RequestOutput.Completion.WaitAsync(watchdog)
        Assert.False(frames.TryRead(out _))
    }

    @Theory
    @InlineData("__galaxyNonObjectiveContinuationCount")
    @InlineData("__galaxyContinuationLease")
    @InlineData("__galaxyOriginatingMessageId")
    public async func PrivateUserControlsCountTowardAdmissionBytes(field string) Task {
        await using let engine = Open(ManualTimeProvider())
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        session.EventDelivery.MaxPendingBytes = 1_000
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        session.EventDelivery.BeforeSelectionForTest = () -> {
            let _ = entered.TrySetResult()
            release.Task.GetAwaiter().GetResult()
        }
        try {
            let active = await Emit(session, "fixture.selecting", ephemeral: true).WaitAsync(watchdog)
            await Task.WhenAll(active.Publication, entered.Task).WaitAsync(watchdog)

            let data = "{\"content\":\"\",\"" + field + "\":\"" + String('x', 1_100) + "\"}"
            let queued = await Emit(session, "user.message", data, true).WaitAsync(watchdog)
            await queued.Publication.WaitAsync(watchdog)
            Assert.False(queued.Snapshot().Data.TryGetProperty(field, out _))
            Assert.True(session.EventDelivery.HasFailed)
            await session.CloseCompletion.WaitAsync(watchdog)
        } finally { release.SetResult() }
    }

    @Fact
    public async func DetachingDuringEncodingReleasesTheRawReservation() Task {
        await using let engine = Open(ManualTimeProvider())
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let attachment = connection.AttachSession(session, borrowed: true)
        let encoded = Counter()
        session.EventDelivery.MaxPendingBytes = 450
        session.EventDelivery.OnEncodeForTest = () -> {
            encoded.Increment()
            attachment.Dispose()
        }

        let data = "{\"text\":\"" + String('x', 300) + "\"}"
        let record = await Emit(session, "fixture.detached", data, true)
        await record.Publication.WaitAsync(watchdog)
        await session.EventDelivery.DrainBeforeReplayAsync().WaitAsync(watchdog)
        Assert.Equal(1, encoded.Value)
        Assert.False(session.EventDelivery.HasFailed)

        session.EventDelivery.OnEncodeForTest = nil
        using let _ = connection.AttachSession(session, borrowed: true)
        let _ = await Emit(session, "fixture.after_detach", ephemeral: true)
        Assert.Equal("fixture.after_detach", (await NextEvent(frames)).GetProperty("type").GetString())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func RetainedBacklogOverflowFailsClosed(countBytes bool) Task {
        await using let engine = Open(ManualTimeProvider())
        using let ready = engine.OpenConnection()
        let frames = Capture(ready)
        using let stalled = engine.OpenConnection()
        using let alsoStalled = engine.OpenConnection()
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let _ = ready.AttachSession(session)
        using let _ = stalled.AttachSession(session)
        using let _ = alsoStalled.AttachSession(session)
        let data = "{\"text\":\"" + String('x', 1_400) + "\"}"
        if countBytes { session.EventDelivery.MaxPendingBytes = 2_400 }
        else { session.EventDelivery.MaxPendingEntries = 4 }
        let _ = await Emit(session, "fixture.shared", data)
        Assert.Equal("fixture.shared", (await NextEvent(frames)).GetProperty("type").GetString())
        let _ = await Emit(session, "fixture.fits")
        Assert.Equal("fixture.fits", (await NextEvent(frames)).GetProperty("type").GetString())
        Assert.False(session.EventDelivery.HasFailed)
        let _ = await Emit(session, "fixture.overflow", data)
        await session.CloseCompletion.WaitAsync(watchdog)
        Assert.True(session.EventDelivery.HasFailed)
        Assert.Null(engine.FindSession(session.PublicId))
    }

    @Fact
    public async func WithdrawalLedgerOverflowFencesIdleWhileSelectionIsBlocked() Task {
        await using let engine = Open(ManualTimeProvider())
        using let first = engine.OpenConnection()
        using let second = engine.OpenConnection()
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let events = session.Route!!.Events
        let _ = await Emit(session, "user.message", "{\"content\":\"\",\"messageId\":\"waiting\"}")
        let waiting = events.WaitForMessageAsync("waiting", CancellationToken.None)
        await events.DrainAsync().WaitAsync(watchdog)
        await session.EventDelivery.DrainBeforeReplayAsync().WaitAsync(watchdog)

        let selection = HoldPoint()
        let closing = HoldPoint()
        session.EventDelivery.BeforeSelectionForTest = selection.Hold
        session.EventDelivery.BeforeFailureCloseForTest = closing.Hold
        try {
            // Each publication contributes two withdrawals but takes only one backlog entry.
            for _ in 0 ... (EventCoreLimits.PendingDeliveryEntries / 2) {
                using let _ = first.AttachSession(session, borrowed: true)
                using let _ = second.AttachSession(session, borrowed: true)
                let record = await Emit(session, "fixture.unselected", ephemeral: true).WaitAsync(watchdog)
                await record.Publication.WaitAsync(watchdog)
            }
            await selection.Entered.Task.WaitAsync(watchdog)
            Assert.False(session.EventDelivery.HasFailed)

            {
                using let _ = first.AttachSession(session, borrowed: true)
                let record = await Emit(session, "fixture.overflow", ephemeral: true).WaitAsync(watchdog)
                await record.Publication.WaitAsync(watchdog)
            }
            let lastRecorded = events.LastRecordedSequence
            Assert.False(await events.TryEmitSessionIdleAsync(false, "interactive", commit -> commit(), CancellationToken.None)
                .WaitAsync(watchdog))
            Assert.Equal(lastRecorded, events.LastRecordedSequence)
            Assert.False(waiting.IsCompleted)
            Assert.True(session.EventDelivery.HasFailed)
            await closing.Entered.Task.WaitAsync(watchdog)
        } finally {
            selection.Resume()
            closing.Resume()
        }
        await session.CloseCompletion.WaitAsync(watchdog)
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> waiting.WaitAsync(watchdog))
    }

    @Fact
    public async func DeliveryOverflowWinsAfterIdleEligibilityBeforeCommit() Task {
        await using let engine = Open(ManualTimeProvider())
        using let connection = engine.OpenConnection()
        let _ = Capture(connection)
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let route = session.Route!!
        let drainer = route.QueueAndTurn.Drainer
        let _ = await route.QueueAndTurn.Queue.EnqueueResumePendingAsync()
        let _ = await Emit(session, "user.message", "{\"content\":\"\",\"messageId\":\"waiting\"}")
        let waiting = route.Events.WaitForMessageAsync("waiting", CancellationToken.None)
        await route.Events.DrainAsync().WaitAsync(watchdog)
        await session.EventDelivery.DrainBeforeReplayAsync().WaitAsync(watchdog)
        drainer.Driver.SetOrThrow(ContinueDriver())
        using let feed = route.Events.SubscribeBroadcast()
        using let _ = connection.AttachSession(session)
        session.EventDelivery.MaxPendingBytes = 600

        let encoding = HoldPoint()
        let idleCommit = HoldPoint()
        let closing = HoldPoint()
        session.EventDelivery.OnEncodeForTest = encoding.Hold
        route.Events.BeforeIdleCommitForTest = idleCommit.Hold
        session.EventDelivery.BeforeFailureCloseForTest = closing.Hold
        try {
            // The raw publication and the drainer's small events fit, but the encoded body does not.
            let data = "{\"text\":\"" + String('x', 410) + "\"}"
            let _ = await Emit(session, "fixture.oversize", data, true).WaitAsync(watchdog)
            await encoding.Entered.Task.WaitAsync(watchdog)
            let draining = drainer.TryDrainAsync()
            await idleCommit.Entered.Task.WaitAsync(watchdog)
            Assert.False(session.EventDelivery.HasFailed)
            let lastRecorded = route.Events.LastRecordedSequence

            encoding.Resume()
            await closing.Entered.Task.WaitAsync(watchdog)
            Assert.True(session.EventDelivery.HasFailed)
            Assert.Same(session, engine.FindSession(session.PublicId))
            idleCommit.Resume()
            Assert.True(await draining.WaitAsync(watchdog))
            Assert.True(drainer.IsProcessing)
            Assert.Equal(lastRecorded, route.Events.LastRecordedSequence)
            Assert.False(waiting.IsCompleted)
            while feed.TryRead(out let record) {
                Assert.False(record.Type is "session.idle" or "session.run_settled", record.Type)
            }
        } finally {
            encoding.Resume()
            idleCommit.Resume()
            closing.Resume()
        }
        await session.CloseCompletion.WaitAsync(watchdog)
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> waiting.WaitAsync(watchdog))
    }

    @Fact
    public async func AttachmentDuringIdleCommitReceivesBothRecords() Task {
        await using let engine = Open(ManualTimeProvider())
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let events = session.Route!!.Events
        let stored = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let resume = ManualResetEventSlim(false)
        events.IdlePairPauseForTest = (stored, resume)
        let writing = Task.Run[RecordedSessionEvent](() -> events.EmitSessionIdleAsync(false, "interactive", CancellationToken.None))
        try {
            await stored.Task.WaitAsync(watchdog)
            let _ = await Task.Run[SessionAttachment](() -> connection.AttachSession(session)).WaitAsync(watchdog)
        } finally {
            resume.Set()
            let _ = await writing.WaitAsync(watchdog)
        }

        Assert.Equal("session.idle", (await NextEvent(frames)).GetProperty("type").GetString())
        Assert.Equal("session.run_settled", (await NextEvent(frames)).GetProperty("type").GetString())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func EncodedByteLimitAppliesWithEveryWriterReady(oneByteOver bool) Task {
        await using let engine = Open(ManualTimeProvider())
        using let first = engine.OpenConnection()
        using let second = engine.OpenConnection()
        let firstFrames = Capture(first)
        let secondFrames = Capture(second)
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let _ = first.AttachSession(session)
        using let _ = second.AttachSession(session)

        // Ephemeral baseline and candidate have the same envelope lengths and no durable parent.
        let _ = await Emit(session, "fixture.bytes", ephemeral: true)
        let cap = (await Next(firstFrames)).Length
        let _ = await Next(secondFrames)
        await session.EventDelivery.DrainBeforeReplayAsync().WaitAsync(watchdog)
        session.EventDelivery.MaxPendingBytes = cap
        let _ = await Emit(session, if oneByteOver { "fixture.bytesx" } else { "fixture.bytes" }, ephemeral: true)

        if !oneByteOver {
            Assert.Equal(cap, (await Next(firstFrames)).Length)
            Assert.Equal(cap, (await Next(secondFrames)).Length)
            Assert.False(session.EventDelivery.HasFailed)
            return
        }
        await session.CloseCompletion.WaitAsync(watchdog)
        Assert.True(session.EventDelivery.HasFailed)
        Assert.True(first.RequestOutput.Complete())
        Assert.True(second.RequestOutput.Complete())
        await Task.WhenAll(first.RequestOutput.Completion, second.RequestOutput.Completion).WaitAsync(watchdog)
        Assert.False(firstFrames.TryRead(out _))
        Assert.False(secondFrames.TryRead(out _))
    }

    @Fact
    public async func ReplayDrainStopsWaitingAtFiveSecondsWithoutSkipping() Task {
        let clock = ManualTimeProvider()
        await using let engine = Open(clock)
        using let ready = engine.OpenConnection()
        let frames = Capture(ready)
        using let delayed = engine.OpenConnection()
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let _ = ready.AttachSession(session)
        using let _ = delayed.AttachSession(session)
        let _ = await Emit(session, "fixture.pending")
        Assert.Equal("fixture.pending", (await NextEvent(frames)).GetProperty("type").GetString())
        await session.Route!!.Events.DrainAsync()
        let drain = session.EventDelivery.DrainBeforeReplayAsync()
        clock.Advance(TimeSpan.FromSeconds(4))
        Assert.False(drain.IsCompleted)
        clock.Advance(TimeSpan.FromSeconds(1))
        await drain.WaitAsync(watchdog)
        Assert.Equal("fixture.pending", (await NextEvent(Capture(delayed))).GetProperty("type").GetString())
        Assert.False(session.EventDelivery.HasFailed)
    }

    @Fact
    public async func SlowSinkDoesNotConsumeTheHandoffBudget() Task {
        let clock = ManualTimeProvider()
        await using let engine = Open(clock)
        using let slow = engine.OpenConnection()
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let sink = GatedSink(release.Task)
        let _ = slow.StartWriter(IdentityEncoder(), sink, UnexpectedFatal)
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let _ = slow.AttachSession(session)
        let _ = await Emit(session, "fixture.begin")
        await sink.Started.Task.WaitAsync(watchdog)
        let _ = await session.Route!!.Events.EmitSessionIdleAsync(false, "interactive", CancellationToken.None)
        await session.Route!!.Events.DrainAsync()
        await session.EventDelivery.DrainBeforeReplayAsync().WaitAsync(watchdog)
        clock.Advance(TimeSpan.FromMinutes(3))
        release.SetResult()
        Assert.Equal("fixture.begin", (await NextEvent(sink.Frames.Reader)).GetProperty("type").GetString())
        Assert.Equal("session.idle", (await NextEvent(sink.Frames.Reader)).GetProperty("type").GetString())
        Assert.False(session.EventDelivery.HasFailed)
    }

    private func Open(clock TimeProvider? = nil) EngineScope ->
        ProcessScope(HostScopeFixture.CreateRegistry()).OpenEngine(LaunchConfiguration(), clock: clock)

    private func Emit(session SessionScope, tag string, data string = "{}", ephemeral bool? = nil,
                      agentId string? = nil) Task[RecordedSessionEvent] ->
        session.Route!!.Events.EmitAsync(session.PublicId,
            EventEmission(FixtureType(tag), FixtureData(tag, data), ephemeral, agentId), CancellationToken.None)

    // Only catalog-public types are delivered, so fixture markers travel as session.info and are restored on receipt.
    private func FixtureType(tag string) string -> if tag.StartsWith("fixture.", StringComparison.Ordinal) { "session.info" } else { tag }

    private func FixtureData(tag string, data string) JsonElement {
        if !tag.StartsWith("fixture.", StringComparison.Ordinal) { return JsonElement.Parse(data) }
        let node = JsonNode.Parse(data)!!.AsObject()
        node["infoType"] = JsonValue.Create("notification")
        node["message"] = JsonValue.Create(tag)
        return JsonElement.Parse(node.ToJsonString())
    }

    private func FixtureView(event JsonElement) JsonElement {
        if event.GetProperty("type").GetString() != "session.info" || !event.TryGetProperty("data", out let data) ||
           !data.TryGetProperty("message", out let marker) || !(marker.GetString()?.StartsWith("fixture.", StringComparison.Ordinal) ?? false) {
            return event
        }
        let node = JsonNode.Parse(event.GetRawText())!!.AsObject()
        node["type"] = JsonValue.Create(marker.GetString())
        return JsonElement.Parse(node.ToJsonString())
    }

    private func Capture(connection ConnectionScope) ChannelReader[ReadOnlyMemory[uint8]] {
        let sink = GatedSink(Task.CompletedTask)
        let _ = connection.StartWriter(IdentityEncoder(), sink, UnexpectedFatal)
        return sink.Frames.Reader
    }

    private func UnexpectedFatal(error Exception) { throw InvalidOperationException("Writer failed.", error) }

    private func Next(frames ChannelReader[ReadOnlyMemory[uint8]]) Task[ReadOnlyMemory[uint8]] ->
        frames.ReadAsync().AsTask().WaitAsync(watchdog)

    private async func NextEvent(frames ChannelReader[ReadOnlyMemory[uint8]]) Task[JsonElement] {
        let frame = await Next(frames)
        let message = JsonElement.Parse(frame.Span)
        Assert.Equal("session.event", message.GetProperty("method").GetString())
        return FixtureView(message.GetProperty("params").GetProperty("event"))
    }

    private class Counter {
        private var value int32
        internal prop Value int32 -> Volatile.Read(in value)
        internal func Increment() { let _ = Interlocked.Increment(ref value) }
    }

    private class HoldPoint {
        internal let Entered TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private let release TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        internal func Hold() {
            let _ = Entered.TrySetResult()
            release.Task.GetAwaiter().GetResult()
        }

        internal func Resume() { let _ = release.TrySetResult() }
    }

    private class ContinueDriver : IRunDriver {
        public func RunAsync(work FifoWork, token CancellationToken) Task[DrainStep] ->
            Task.FromResult[DrainStep](DrainStep.Continue())
    }

    private class IdentityEncoder : IFrameEncoder {
        public func Encode(body ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] -> body
    }

    private class GatedSink(release Task) : IOutboundFrameSink {
        internal let Started TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Frames Channel[ReadOnlyMemory[uint8]] = Channel.CreateUnbounded[ReadOnlyMemory[uint8]]()

        public async func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
            let _ = Started.TrySetResult()
            await release.WaitAsync(cancellationToken).ConfigureAwait(false)
            let _ = Frames.Writer.TryWrite(frame)
        }

        public func FlushAsync(cancellationToken CancellationToken) ValueTask -> ValueTask.CompletedTask
    }
}
