package Galaxy.Runtime.Core.Events

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Base.Tools
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Prompts
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Linq
import System.Security.Cryptography
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class RunHistoryShape(Options HistoryPreparationOptions, StripReasoning bool, StillCurrent Func[bool])
internal data class ListingJournalState(LiveTimestamp string?, DurableTimestamp string?, HasContent bool, Detached bool,
                                       Summary string?)

internal class SessionEventCore : IDisposable {
    private sealed class UsagePublicationDroppedException : Exception("Assistant usage event was dropped.") {}

    private data class Prepared(Input EventEmission, Envelope SessionEventEnvelope, Controls UserMessageControls?)
    private data class InlineSkillBody(Ordinal int64, Content string, OriginalLength int32)
    shared {
        private func SkillContentId(body string) string ->
            "sha256:" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(body)))

        private let noPaths JsonElement = JsonElement.Parse("[]")

        private func ListingSummary(content string) string? {
            var end = content.Length
            for marker in []string{ModelVisibleTags.Open(ModelVisibleTags.SystemReminder), ModelVisibleTags.Open(ModelVisibleTags.Reminder)} {
                let index = content.IndexOf(marker, StringComparison.Ordinal)
                if index >= 0 { end = Math.Min(end, index) }
            }
            let normalized = StringBuilder(Math.Min(end, 501))
            var space = false
            for i in 0 ... end {
                let ch = content[i]
                if char.IsWhiteSpace(ch) {
                    space = normalized.Length != 0
                } else if !char.IsControl(ch) {
                    if space { let _ = normalized.Append(' ') }
                    let _ = normalized.Append(ch)
                    space = false
                    if normalized.Length > 500 {
                        // Leave a surrogate pair together at the truncation boundary.
                        normalized.Length = if char.IsHighSurrogate(normalized[499]) { 499 } else { 500 }
                        return normalized.ToString() + "..."
                    }
                }
            }
            return if normalized.Length == 0 { nil } else { normalized.ToString() }
        }
    }
    private let key RegistryKey
    internal prop SessionId string -> key.Id
    private let writeLock RecursiveReadWriteLock
    private let publicationLock object = Object()
    private let stateLock object = Object()
    private let historyLease RecursiveReadWriteLock = RecursiveReadWriteLock()
    private let envelopes EventEnvelopeWriter
    private let clock TimeProvider
    private let redaction RedactionFilter?
    private let completion MessageCompletionTracker = MessageCompletionTracker()
    private let selection Func[EventModelSelection?]?
    private let stamp Func[EventEmission, JsonElement]?
    private let applyProjection Action[RecordedSessionEvent]?
    private let durable List[RecordedSessionEvent] = List[RecordedSessionEvent]()
    private var conversation ConversationProjection = ConversationProjection.Empty
    private var workingConversation ConversationProjection?
    private var currentRunInteractionId string?
    internal prop CurrentRunInteractionId string? -> Volatile.Read(in currentRunInteractionId)
    private let positions Dictionary[string, int32] = Dictionary[string, int32](StringComparer.Ordinal)
    private let skillBodies Dictionary[string, InlineSkillBody] = Dictionary[string, InlineSkillBody](StringComparer.Ordinal)
    private let skillAliases Dictionary[string, InlineSkillBody] = Dictionary[string, InlineSkillBody](StringComparer.Ordinal)
    private let lastRequestTools Dictionary[string, (JsonElement, int64)] =
        Dictionary[string, (JsonElement, int64)](StringComparer.Ordinal)
    private let toolRefreshAnnouncements Dictionary[string, int64] = Dictionary[string, int64](StringComparer.Ordinal)
    private let externalToolAnnouncements Dictionary[string, int64] = Dictionary[string, int64](StringComparer.Ordinal)
    private var sessionExternalToolAnnouncement int64
    private let ephemeralById Dictionary[string, RecordedSessionEvent] =
        Dictionary[string, RecordedSessionEvent](StringComparer.Ordinal)
    private let ephemeralEvents Queue[RecordedSessionEvent] = Queue[RecordedSessionEvent]()
    private var evictedThrough int64
    private let broadcast BroadcastEventFanout = BroadcastEventFanout()
    private let externalizer Externalizer
    private let listeners List[Action[RecordedSessionEvent]] = List[Action[RecordedSessionEvent]]()
    private let trackCompletion Action[RecordedSessionEvent]?
    private let reportFault Action[Exception]?
    private let abortDiagnostic Action[string, JsonElement]?
    private let abortToolNames Func[IReadOnlySet[string]?]?
    private var deferredAbort (EventEmission, EventEmission)?
    private let isCurrent Func[bool]
    private let admit Func[AdmissionLease?]?
    private let admitFromBridge Func[AdmissionLease?]?
    private let delivery SessionEventDelivery?
    private let sequencer PublicationSequencer
    private let shutdownMetrics SessionShutdownMetrics = SessionShutdownMetrics()
    private var ordinal int64
    private var handlerNumber int64
    private var closed bool
    private var sealedForShutdown bool
    private var hostDeliveryStarted int32
    private var modifiedAt DateTimeOffset
    private var latestLiveTimestamp string?
    private var hasListingContent bool
    private var detachedForListing bool
    private var sawRootUserMessage bool
    private var listingSummary string?
    private var lastSteeringMessageId string?
    private var streaming bool
    internal func SetStreaming(value bool) -> Volatile.Write(ref streaming, value)
    internal var BeforeIdleCommitForTest Action? = nil
    internal var BeforeEventCommitForTest Action[string]? = nil
    internal var IdlePairPauseForTest (TaskCompletionSource, ManualResetEventSlim)? = nil

    internal init(key RegistryKey, writeLock RecursiveReadWriteLock, clock TimeProvider, isCurrent Func[bool],
                  publisher RecordedEventPublisher? = nil,
                  trackCompletion Action[RecordedSessionEvent]? = nil,
                  queueWarning Action[int32]? = nil, reportFault Action[Exception]? = nil,
                  admit Func[AdmissionLease?]? = nil, isRegistered Func[bool]? = nil,
                  workerScope OwnedTaskScope? = nil, redaction RedactionFilter? = nil,
                  selection Func[EventModelSelection?]? = nil, stamp Func[EventEmission, JsonElement]? = nil,
                  followUp Func[RecordedSessionEvent, CancellationToken, Task]? = nil,
                  applyProjection Action[RecordedSessionEvent]? = nil, externalizer Externalizer? = nil,
                  admitFromBridge Func[AdmissionLease?]? = nil, delivery SessionEventDelivery? = nil, streaming bool = true,
                  activity SessionActivity? = nil, abortDiagnostic Action[string, JsonElement]? = nil,
                  abortToolNames Func[IReadOnlySet[string]?]? = nil) {
        this.key = key
        this.writeLock = writeLock
        this.isCurrent = isCurrent
        this.admit = admit
        this.admitFromBridge = admitFromBridge ?? admit
        this.delivery = delivery
        this.streaming = streaming
        this.trackCompletion = trackCompletion
        this.reportFault = reportFault
        this.abortDiagnostic = abortDiagnostic
        this.abortToolNames = abortToolNames
        this.clock = clock
        this.redaction = redaction
        this.selection = selection
        this.stamp = stamp
        this.applyProjection = applyProjection
        this.externalizer = externalizer ?? Externalizer()
        this.activity = activity
        modifiedAt = clock.GetUtcNow()
        envelopes = EventEnvelopeWriter(clock)
        sequencer = PublicationSequencer(clock, isRegistered ?? isCurrent, publisher ?? RecordedEventPublisher(),
            queueWarning, reportFault, workerScope, followUp, RetireEvicted)
    }

    private let activity SessionActivity?

    internal func EmitAsync(sessionId string, type string, payload JsonElement, ephemeral bool?, agentId string?,
                            token CancellationToken) Task[RecordedSessionEvent] ->
        EmitAsync(sessionId, EventEmission(type, payload, ephemeral, agentId), token)

    internal func AdmitRun() RunWriter? {
        RejectListenerReentry()
        let admission = admit?.Invoke()
        return if admit != nil && admission == nil { nil } else { RunWriter(this, admission) }
    }

    internal func ReadConversation() ConversationProjection {
        lock stateLock { return workingConversation ?? conversation }
    }

    internal func ReadPersistedConversation() ConversationProjection {
        lock stateLock { return conversation }
    }

    internal async func RewriteHistoryAsync(rewrite Func[ImmutableList[CanonicalMessage], ImmutableList[CanonicalMessage]],
                                            token CancellationToken) Task {
        RejectListenerReentry()
        using let owner = LockOwnerScope.Enter()
        using let lease = await historyLease.AcquireWriteAsync("rewrite conversation history", token).ConfigureAwait(false)
        lock publicationLock {
            lock stateLock {
                if workingConversation != nil { throw InvalidOperationException("Cannot rewrite history from its active run.") }
                conversation = conversation with { ChatMessages = rewrite(conversation.ChatMessages) }
            }
        }
    }

    private func BeginConversation(interactionId string?) RunConversation {
        RejectListenerReentry()
        lock publicationLock {
            lock stateLock {
                if workingConversation != nil { throw InvalidOperationException("A root conversation is already active.") }
                workingConversation = conversation with { RequestRun = Object() }
                let priorInteraction = currentRunInteractionId
                Volatile.Write(ref currentRunInteractionId, interactionId)
                return RunConversation(this, priorInteraction)
            }
        }
    }

    internal sealed class RunConversation(core SessionEventCore, priorInteraction string?) : IDisposable {
        private var closed bool
        private var nativeDocuments ImmutableHashSet[string]?

        internal prop MessageCount int32 -> core.ReadConversation().ChatMessages.Count

        internal func BindNativeDocuments(model UserMessageModel) {
            nativeDocuments = ImmutableHashSet.CreateRange(StringComparer.OrdinalIgnoreCase, NativeDocumentRouting.Supported(model))
        }

        internal func ContinuationEffort(model string?) string? {
            let history = core.ReadConversation().ChatMessages
            for var index = history.Count - 1; index >= 0; index-- {
                if let baseline = history[index].ResponsesReasoning {
                    if model == nil || baseline.Model == model { return baseline.Effort }
                }
            }
            return nil
        }

        internal func AddRetained(message CanonicalMessage) {
            core.RejectListenerReentry()
            lock core.publicationLock {
                ObjectDisposedException.ThrowIf(closed, this)
                lock core.stateLock {
                    let state = core.workingConversation!!
                    core.workingConversation = state with {
                        ChatMessages = state.ChatMessages.Add(state.Attribute(message with { Durability = MessageDurability.RunRetained }))
                    }
                }
            }
        }

        internal func RewriteToolCalls(start int32, originals IReadOnlyList[TurnToolCall],
                                       effective IReadOnlyList[TurnToolCall]) {
            if originals.Count != effective.Count || originals.SequenceEqual(effective) { return }
            lock core.publicationLock {
                ObjectDisposedException.ThrowIf(closed, this)
                lock core.stateLock {
                    let state = core.workingConversation!!
                    if state.AbortPending { return }
                    let history = state.ChatMessages.ToBuilder()
                    let replacements = Dictionary[ToolCall, ToolCall](ReferenceEqualityComparer.Instance)
                    var occurrence = 0
                    for index in start ... history.Count {
                        let assistant = history[index]
                        guard let calls = assistant.ToolCalls else { continue }
                        var updated ImmutableList[ToolCall].Builder? = nil
                        for position in 0 ... calls.Count {
                            let call = calls[position]
                            if call.ExecutionSuppressed { continue }
                            if occurrence >= originals.Count { break }
                            let old = originals[occurrence]
                            let next = effective[occurrence]
                            occurrence++
                            if old == next || call.Id != old.Id || call.Caller?.CallerId != old.Caller ||
                                old.Id != next.Id || old.Caller != next.Caller || old.Name != next.Name || next.Custom != old.Custom {
                                continue
                            }
                            let raw = next.Input
                            let input ToolInput = if next.Custom { CustomInput(call.Input.Name, core.redaction?.Redact(raw) ?? raw) }
                                else {
                                    let args = JsonElement.Parse(raw, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
                                    let safe = core.redaction?.RedactJsonValues(args) ?? args
                                    FunctionInput(call.Input.Name, safe.GetRawText())
                                }
                            let replacement = call with { Input = input }
                            updated ??= calls.ToImmutableList().ToBuilder()
                            updated[position] = replacement
                            replacements.Add(call, replacement)
                        }
                        if updated != nil { history[index] = assistant with { ToolCalls = updated.ToImmutable() } }
                    }
                    if replacements.Count == 0 { return }
                    for index in start ... history.Count {
                        let message = history[index]
                        if message.PairedCall is ToolCall paired && replacements.TryGetValue(paired, out let replacement) {
                            history[index] = message with { PairedCall = replacement }
                        }
                    }
                    core.workingConversation = state with { ChatMessages = history.ToImmutable() }
                }
            }
        }

        internal func WriteModelMessages(writer Utf8JsonWriter, requestOnly IReadOnlyList[CanonicalMessage]? = nil,
                                         options HistoryPreparationOptions? = nil,
                                         preparedPrefix ImmutableList[CanonicalMessage]? = nil) ->
            ModelConversation.Write(writer, core.ReadConversation(), requestOnly,
                if options != nil && nativeDocuments != nil { options with { NativeDocuments = nativeDocuments } } else { options },
                preparedPrefix)

        internal func BuildRequestMessages(prefix ImmutableList[CanonicalMessage]?) ImmutableList[CanonicalMessage] {
            let messages = ModelConversation.BuildRequestMessages(core.ReadConversation(), prefix)
            let supported = nativeDocuments
            return if supported != nil { HistoryPreparation.FilterNativeDocuments(messages, supported) } else { messages }
        }

        internal func Persist(terminalTool bool, reshape RunHistoryShape?) {
            if closed { return }
            let snapshot = core.ReadConversation()
            let reshaped = if reshape != nil {
                HistoryPreparation.ReshapeForModelSwitch(snapshot.ChatMessages, reshape.Options, reshape.StripReasoning,
                    rewriteToolCalls: snapshot.PendingToolCalls.IsEmpty)
            } else { nil }
            lock core.publicationLock {
                if closed { return }
                closed = true
                lock core.stateLock {
                    let current = core.workingConversation!!
                    var messages = if reshaped != nil && object.ReferenceEquals(snapshot, current) &&
                        reshape!!.StillCurrent() { reshaped } else { current.ChatMessages }
                    if terminalTool {
                        // A terminal tool does not promote this run's temporary working context.
                        messages = messages.RemoveAll(message -> message.Durability == MessageDurability.RunRetained &&
                            object.ReferenceEquals(message.RequestRun, current.RequestRun))
                    }
                    core.conversation = current with { ChatMessages = messages, RequestRun = nil }
                    core.workingConversation = nil
                    Volatile.Write(ref core.currentRunInteractionId, priorInteraction)
                }
            }
        }

        public func Dispose() -> Persist(false, nil)
    }

    internal func CommitStart(start SessionStartEventBuilder, activate Action, token CancellationToken) {
        var reservation PublicationTicket? = nil
        try {
            let record = StageAndCommitStart(start, activate, token, ref reservation)
            reservation!!.Release(record)
        } finally {
            reservation?.Dispose()
        }
    }

    // The caller holds the session state writer, keeping the drained prefix stable.
    internal func CommitResume(emission EventEmission, accept Action[ReadOnlyMemory[uint8]], token CancellationToken) {
        var reservation PublicationTicket? = nil
        try {
            var record RecordedSessionEvent
            lock publicationLock {
                token.ThrowIfCancellationRequested()
                if closed || sealedForShutdown { throw ObjectDisposedException(nameof(SessionEventCore)) }
                if ordinal == int64.MaxValue { throw OverflowException("Session event sequence exhausted.") }
                let prepared = Prepare(emission)
                let envelope = prepared.Envelope
                if FindRecorded(envelope.Id) != nil { throw EventEmissionException("Duplicate resume event ID.") }
                envelope.ParentId = envelopes.LiveParent()
                let projected = Project(ReadConversation(), prepared)
                let frame = if emission.ResumeReplyConnection == nil { ReadOnlyMemory[uint8].Empty } else {
                    let publicEnvelope = externalizer.History(envelope) ??
                        throw EventEmissionException("The resume event is not public.")
                    ReadOnlyMemory[uint8](SessionEventDelivery.Encode(key.Id, publicEnvelope))
                }
                let timestamp = clock.GetUtcNow()
                let ticket = sequencer.Reserve()
                reservation = ticket
                BeforeEventCommitForTest?.Invoke(emission.Type)
                accept(frame)
                modifiedAt = timestamp
                record = Record(prepared, ticket, projected)
            }
            reservation!!.Release(record)
        } finally {
            reservation?.Dispose()
        }
    }

    internal async func EmitShutdownAsync(startedAt DateTimeOffset, shutdownType string, runtimeInstanceId string,
                                          errorReason string? = nil) Task {
        RejectListenerReentry()
        using let owner = LockOwnerScope.Enter()
        let write = await writeLock.AcquireWriteAsync("record session shutdown", CancellationToken.None).ConfigureAwait(false)
        var reservation PublicationTicket? = nil
        try {
            let batch = RecordShutdown(write, startedAt, shutdownType, runtimeInstanceId, errorReason, ref reservation)
            reservation?.Release(batch)
        } finally {
            reservation?.Dispose()
        }
    }

    private func RecordShutdown(write WriteLockGuard, startedAt DateTimeOffset, shutdownType string,
                                runtimeInstanceId string, errorReason string?,
                                ref reservation PublicationTicket?) []RecordedSessionEvent {
        using let held = write
        let builder = shutdownMetrics.Build(startedAt, shutdownType, runtimeInstanceId, errorReason)
        let (_, records) = RecordUnderWrite(EventEmission(builder.EventType, builder.BuildRawData()), nil,
            CancellationToken.None, ref reservation, terminal: true)
        return records
    }

    private func StageAndCommitStart(start SessionStartEventBuilder, activate Action, token CancellationToken,
                                     ref reservation PublicationTicket?) RecordedSessionEvent {
        using let owner = LockOwnerScope.Enter()
        using let write = writeLock.TryAcquireWrite("record session start") ??
            throw InvalidOperationException("Session state is busy.")
        lock publicationLock {
            token.ThrowIfCancellationRequested()
            if closed { throw ObjectDisposedException(nameof(SessionEventCore)) }
            if ordinal != 0L { throw EventEmissionException("Session start must be the first event.") }
            let trigger = Prepare(EventEmission(start.EventType, start.BuildRawData()))
            envelopes.RequireLiveParent(trigger.Input, envelopes.LiveParent())
            let projected = Project(ReadConversation(), trigger)
            let timestamp = clock.GetUtcNow()
            let ticket = sequencer.Reserve()
            reservation = ticket
            // Until activation succeeds, no history, listener, or feed can see the start.
            token.ThrowIfCancellationRequested()
            activate()
            modifiedAt = timestamp
            return Record(trigger, ticket, projected)
        }
    }

    internal sealed class RunWriter(core SessionEventCore, admission AdmissionLease?) : IDisposable {
        private var disposed int32

        internal func AcquireHistoryAsync(token CancellationToken) Task[ReadLockGuard] ->
            core.historyLease.AcquireReadAsync(token)

        internal func BeginConversation(interactionId string? = nil) RunConversation {
            ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
            return core.BeginConversation(interactionId)
        }

        internal func EmitAsync(emission EventEmission) Task[RecordedSessionEvent?] {
            ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
            return core.EmitAdmittedAsync(emission, CancellationToken.None, nil)
        }

        internal func EmitCompletionAsync(emission EventEmission, token CancellationToken) Task[RecordedSessionEvent?] {
            ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
            return core.EmitAdmittedAsync(emission, token, nil)
        }

        internal func EmitAssistantWithStartsAsync(assistant EventEmission,
            starts Func[JsonElement, IReadOnlyList[EventEmission]], token CancellationToken) Task[bool] {
            ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
            return core.EmitAssistantWithStartsAsync(assistant, starts, token)
        }

        internal func EmitTurnStartAsync(start EventEmission, previous EventEmission?, token CancellationToken)
                                         Task[RecordedSessionEvent?] {
            ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
            return if previous == nil { core.EmitAdmittedAsync(start, token, nil) }
                else { core.EmitAdmittedAsync(previous, token, start) }
        }

        internal var AbortToolSurface SessionToolSurface?

        internal func EmitRunEndAsync(originatingMessageId string?, finish Func[string], turnEnd EventEmission?,
                                     error EventEmission?) Task[RecordedSessionEvent?] {
            ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
            return core.CommitRunEndAsync(originatingMessageId, finish, turnEnd, error, AbortToolSurface)
        }

        internal prop Redaction RedactionFilter? -> core.redaction

        internal prop AttachmentAssets IReadOnlyDictionary[string, JsonElement] -> core.ReadConversation().BinaryAssets

        internal func EnsureAttachmentAssetAsync(asset StagedAttachmentAsset, agentId string?) Task {
            ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
            return core.EmitAdmittedAsync(EventEmission("session.binary_asset", asset.Payload, AgentId: agentId),
                CancellationToken.None, nil, binaryAssetId: asset.AssetId)
        }

        internal func PrepareAssistantChunks(chunks IReadOnlyList[EventEmission]) IReadOnlyList[EventEmission] ->
            core.RedactAssistantChunks(chunks)

        internal func ToolsChanged(model string, tools JsonElement, update ExternalToolUpdate?) bool {
            lock core.stateLock {
                let revision = update?.Revision ?? 0L
                let (previous, previousRevision) = core.lastRequestTools.GetValueOrDefault(model)
                let replacement = core.LatestExternalToolAnnouncement(model)
                if revision < previousRevision || revision < replacement { return false }
                var announced = (revision == replacement && revision > previousRevision) ||
                    update?.Covers(model, previousRevision) == true
                if core.toolRefreshAnnouncements.TryGetValue(model, out let refreshed) && refreshed <= revision {
                    let _ = core.toolRefreshAnnouncements.Remove(model)
                    announced = announced || refreshed == revision
                }
                let projected = if tools.ValueKind == JsonValueKind.Array && tools.GetArrayLength() != 0 { tools } else { default(JsonElement) }
                let changed = !OpaqueJsonEquality.Same(previous, projected)
                let snapshot = if !changed { previous } else if projected.ValueKind == JsonValueKind.Array { projected.Clone() }
                    else { projected }
                core.lastRequestTools[model] = (snapshot, revision)
                return changed && !announced
            }
        }

        internal async func AnnounceToolRefreshAsync(model string, agentId string?, previous ExternalToolUpdate?,
                                                     refreshed ExternalToolUpdate?, token CancellationToken) Task {
            token.ThrowIfCancellationRequested()
            if refreshed?.Covers(model, previous?.Revision ?? 0L) == true { return }
            lock core.stateLock {
                let revision = refreshed?.Revision ?? 0L
                if revision < core.LatestExternalToolAnnouncement(model) { return }
                if core.toolRefreshAnnouncements.TryGetValue(model, out let announced) && revision <= announced { return }
                core.toolRefreshAnnouncements[model] = revision
            }
            let builder = SessionToolsUpdatedEventBuilder(model)
            let _ = await EmitCompletionAsync(EventEmission(builder.EventType, builder.BuildRawData(), true, agentId),
                token).ConfigureAwait(false)
        }

        internal async func PublishUsageAsync(build Func[EventEmission?]) Task {
            try {
                if let usage = build() {
                    let pending = EmitAsync(usage)
                    let _ = await pending.ConfigureAwait(false)
                }
            } catch (Exception) {
                // The exception and payload can contain registered secrets.
                core.Report(UsagePublicationDroppedException())
            }
        }

        internal async func EmitPromptAsync(prompt PromptPublication, agentId string?,
                                          token CancellationToken) Task[RecordedSessionEvent] {
            ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
            let builder = prompt.Draft()
            let pending = core.EmitAdmittedAsync(EventEmission(builder.EventType, builder.BuildRawData(), AgentId: agentId),
                token, nil, prompt)
            return (await pending.ConfigureAwait(false))!!
        }

        internal func PreparePrompt(cache PreparedPromptCache, inputs PromptCapture) PreparedPromptContext ->
            cache.Prepare(inputs, core.redaction?.Snapshot())

        internal func RedactPreparationText(text string) string -> core.redaction?.Redact(text) ?? text

        internal func ReportSuppressedRunFailure() ->
            core.Report(InvalidOperationException("A run error was suppressed because the run was cancelled."))

        internal func ReportToolPhaseInterruption(fields JsonElement) ->
            core.abortDiagnostic?.Invoke("tool phase interrupted", fields)

        public func Dispose() {
            if Interlocked.Exchange(ref disposed, 1) == 0 { admission?.Dispose() }
        }
    }

    internal async func EmitAsync(sessionId string, emission EventEmission, token CancellationToken,
                                  receipt EventEmission? = nil) Task[RecordedSessionEvent] ->
        (await TryEmitAsync(sessionId, emission, token, receipt).ConfigureAwait(false)) ??
            throw EventEmissionException("Streaming events are disabled for this session.")

    internal async func TryEmitAsync(sessionId string, emission EventEmission, token CancellationToken,
                                     receipt EventEmission? = nil) Task[RecordedSessionEvent?] {
        RejectListenerReentry()
        if sessionId != key.Id { throw EventEmissionException("Event session id does not match its owner.") }
        using let admission = if admit == nil { nil } else { admit() ?? throw ObjectDisposedException(nameof(SessionEventCore)) }
        return await EmitAdmittedAsync(emission, token, receipt).ConfigureAwait(false)
    }

    internal async func TryPublishAsync(sessionId string, emission EventEmission, token CancellationToken) Task {
        if let emitted = await TryEmitAsync(sessionId, emission, token).ConfigureAwait(false) {
            await emitted.Publication.ConfigureAwait(false)
        }
    }

    internal async func CommitAbortAsync(reason string, claim Func[bool], cancel Action,
                                         token CancellationToken, canDrainTools Func[bool]? = nil) Task {
        RejectListenerReentry()
        using let admission = if admit == nil { nil } else { admit() ?? throw ObjectDisposedException(nameof(SessionEventCore)) }
        let abort = AbortEventBuilder(reason)
        let notice = SessionInfoEventBuilder(SessionInfoType(SessionInfoType.Cancellation),
            InterfaceStrings.Format(StringKeys.S03_006))
        let report = EventEmission(abort.EventType, abort.BuildRawData(), false)
        let notification = EventEmission(notice.EventType, notice.BuildRawData(), true)
        using let owner = LockOwnerScope.Enter()
        var reservation PublicationTicket? = nil
        try {
            var batch []RecordedSessionEvent
            {
                using let write = await writeLock.AcquireWriteAsync("abort session", token).ConfigureAwait(false)
                let state = ReadConversation()
                if state.TurnOutput != nil && state.AbortStarts != nil &&
                    state.PendingToolCalls.Values.Any(matches -> matches.UnansweredCount != 0) &&
                    canDrainTools?.Invoke() == true {
                    token.ThrowIfCancellationRequested()
                    if claim() && deferredAbort == nil {
                        // Cancel immediately; accepted real completions must precede the authoritative abort row.
                        deferredAbort = (report, notification)
                        cancel()
                    }
                    return
                }
                let (record, records) = RecordUnderWrite(report, notification, token, ref reservation, tryApply: claim)
                if record == nil { return }
                cancel()
                batch = records
            }
            reservation!!.Release(batch)
        } finally { reservation?.Dispose() }
    }

    private async func CommitRunEndAsync(origin string?, finish Func[string], turnEnd EventEmission?,
                                        error EventEmission?, offered SessionToolSurface?) Task[RecordedSessionEvent?] {
        RejectListenerReentry()
        using let owner = LockOwnerScope.Enter()
        var reservation PublicationTicket? = nil
        try {
            let records = List[RecordedSessionEvent]()
            var terminalError RecordedSessionEvent? = nil
            {
                using let write = await writeLock.AcquireWriteAsync("commit run end", CancellationToken.None).ConfigureAwait(false)
                lock publicationLock {
                    if closed || sealedForShutdown { throw ObjectDisposedException(nameof(SessionEventCore)) }
                    if origin != nil { BeforeEventCommitForTest?.Invoke("session.run_ended") }
                    let outcome = finish()
                    let batch = List[Prepared]()
                    let projections = List[ConversationProjection]()
                    var state = ReadConversation()
                    let rootEnd = turnEnd?.AgentId == nil && (origin != nil || turnEnd != nil)
                    if outcome == "aborted" && rootEnd {
                        if let deferred = deferredAbort {
                            BeforeEventCommitForTest?.Invoke("abort")
                            batch.Add(Prepare(deferred.Item1))
                            batch.Add(Prepare(deferred.Item2))
                            for event in batch {
                                state = Project(state, event)
                                projections.Add(state)
                            }
                        }
                        for emission in ConversationAbortRepair.Completions(state, abortToolNames?.Invoke(), offered) {
                            batch.Add(Prepare(emission))
                        }
                    }
                    if turnEnd != nil { batch.Add(Prepare(turnEnd)) }
                    if error != nil && outcome != "aborted" { batch.Add(Prepare(error)) }
                    if origin != nil {
                        batch.Add(Prepare(EventEmission("session.run_ended", EventEmissionFields.Payload(Dictionary[string, JsonElement]{
                            ["originatingMessageId"] = EventEmissionFields.StringValue(origin),
                            ["outcome"] = EventEmissionFields.StringValue(outcome)
                        }))))
                    }
                    if batch.Count == 0 { return nil }
                    if ordinal > int64.MaxValue - int64(batch.Count) { throw OverflowException("Session event sequence exhausted.") }
                    for i in projections.Count ... batch.Count {
                        state = Project(state, batch[i])
                        projections.Add(state)
                    }
                    let ticket = sequencer.Reserve()
                    reservation = ticket
                    // Store the whole terminal batch before notifying the RPC completion tracker.
                    lock stateLock {
                        modifiedAt = clock.GetUtcNow()
                        for i in 0 ... batch.Count {
                            let recorded = StoreRecordLocked(batch[i], ticket, projections[i], ordinal + int64(i) + 1L)
                            records.Add(recorded)
                            if recorded.Type == "session.error" { terminalError = recorded }
                        }
                        Volatile.Write(ref ordinal, ordinal + int64(batch.Count))
                    }
                    if outcome == "aborted" && rootEnd { deferredAbort = nil }
                    for i in 0 ... batch.Count { NotifyRecorded(batch[i], records[i]) }
                }
            }
            reservation!!.Release(records.ToArray())
            return terminalError
        } finally { reservation?.Dispose() }
    }

    internal async func TryEmitClaimedAsync(emission EventEmission, claim Func[bool],
                                          token CancellationToken) Task[RecordedSessionEvent?] {
        RejectListenerReentry()
        using let admission = if admit == nil { nil } else { admit() ?? throw ObjectDisposedException(nameof(SessionEventCore)) }
        using let owner = LockOwnerScope.Enter()
        var reservation PublicationTicket? = nil
        try {
            var record RecordedSessionEvent?
            var batch []RecordedSessionEvent
            {
                using let write = await writeLock.AcquireWriteAsync("commit claimed event", token).ConfigureAwait(false)
                let (committed, records) = RecordUnderWrite(emission, nil, token, ref reservation, tryApply: claim)
                record = committed
                batch = records
            }
            if record != nil { reservation!!.Release(batch) }
            return record
        } finally { reservation?.Dispose() }
    }

    internal async func EmitFromBridgeAsync(sessionId string, emission EventEmission,
                                          token CancellationToken) Task[RecordedSessionEvent?] {
        RejectListenerReentry()
        if sessionId != key.Id || (admitFromBridge == nil && !isCurrent()) {
            throw StructuredRequestException(SessionPreparation.UnknownSession("emit_event", sessionId))
        }
        using let admission = if admitFromBridge == nil { nil } else {
            admitFromBridge() ?? throw StructuredRequestException(SessionPreparation.UnknownSession("emit_event", sessionId))
        }
        return await EmitAdmittedAsync(emission, token, nil).ConfigureAwait(false)
    }

    private async func EmitAdmittedAsync(emission EventEmission, token CancellationToken,
                                         receipt EventEmission?, prompt PromptPublication? = nil,
                                         binaryAssetId string? = nil) Task[RecordedSessionEvent?] {
        RejectListenerReentry()
        RejectRootStart(emission)
        if receipt != nil { RejectRootStart(receipt) }
        token.ThrowIfCancellationRequested()
        let streams = Volatile.Read(in streaming)
        if !streams && CreateEventGate.IsStreamingOnly(emission.Type) { return nil }
        let enabledReceipt = if !streams && receipt != nil && CreateEventGate.IsStreamingOnly(receipt.Type) { nil } else { receipt }
        using let owner = LockOwnerScope.Enter()
        let write = await writeLock.AcquireWriteAsync("record session event", token).ConfigureAwait(false)
        var reservation PublicationTicket? = nil
        try {
            if binaryAssetId != nil && ReadConversation().BinaryAssets.ContainsKey(binaryAssetId) {
                write.Dispose()
                return nil
            }
            let (record, batch) = RecordAndRelease(write, emission, enabledReceipt, token, ref reservation, prompt)
            reservation?.Release(batch)
            return record
        } finally {
            reservation?.Dispose()
        }
    }

    internal func MarkExternalToolUpdate(update ExternalToolUpdate) {
        lock stateLock {
            if let model = update.Model { externalToolAnnouncements[model] = update.Revision }
            else { sessionExternalToolAnnouncement = update.Revision }
        }
    }

    private func LatestExternalToolAnnouncement(model string) int64 ->
        Math.Max(sessionExternalToolAnnouncement, externalToolAnnouncements.GetValueOrDefault(model))

    private async func EmitAssistantWithStartsAsync(assistant EventEmission,
        starts Func[JsonElement, IReadOnlyList[EventEmission]], token CancellationToken) Task[bool] {
        RejectListenerReentry()
        using let owner = LockOwnerScope.Enter()
        let write = await writeLock.AcquireWriteAsync("record assistant and tool starts", token).ConfigureAwait(false)
        var reservation PublicationTicket? = nil
        try {
            let records = CommitAssistantWithStarts(write, assistant, starts, token, ref reservation)
            reservation?.Release(records)
            return records.Length != 0
        } finally { reservation?.Dispose() }
    }

    private func CommitAssistantWithStarts(write WriteLockGuard, assistant EventEmission,
        starts Func[JsonElement, IReadOnlyList[EventEmission]], token CancellationToken,
        ref reservation PublicationTicket?) []RecordedSessionEvent {
        using let held = write
        lock publicationLock {
            token.ThrowIfCancellationRequested()
            if closed || sealedForShutdown { throw ObjectDisposedException(nameof(SessionEventCore)) }
            let trigger = Prepare(assistant)
            if FindRecorded(trigger.Envelope.Id) != nil { return Array.Empty[RecordedSessionEvent]() }
            let events = starts(trigger.Envelope.Data)
            let prepared = List[Prepared](events.Count + 1){trigger}
            for emission in events { prepared.Add(Prepare(emission)) }
            let ids = HashSet[string](StringComparer.Ordinal)
            let projected = List[ConversationProjection](prepared.Count)
            var state = ReadConversation()
            var parent = envelopes.LiveParent()
            for item in prepared {
                if !ids.Add(item.Envelope.Id) || FindRecorded(item.Envelope.Id) != nil {
                    throw EventEmissionException("Duplicate event ID in assistant completion.")
                }
                envelopes.RequireLiveParent(item.Input, parent)
                if envelopes.CanParent(item.Envelope) { parent = item.Envelope.Id }
                state = Project(state, item)
                projected.Add(state)
            }
            if ordinal > int64.MaxValue - int64(prepared.Count) { throw OverflowException("Session event sequence exhausted.") }
            let ticket = sequencer.Reserve()
            reservation = ticket
            let timestamp = clock.GetUtcNow()
            let records = [prepared.Count]RecordedSessionEvent
            BeforeEventCommitForTest?.Invoke(assistant.Type)
            token.ThrowIfCancellationRequested()
            lock stateLock {
                modifiedAt = timestamp
                for i in 0 ... prepared.Count {
                    records[i] = StoreRecordLocked(prepared[i], ticket, projected[i], ordinal + int64(i) + 1L)
                }
                Volatile.Write(ref ordinal, ordinal + int64(prepared.Count))
            }
            for i in 0 ... prepared.Count { NotifyRecorded(prepared[i], records[i]) }
            return records
        }
    }

    private func RejectRootStart(emission EventEmission) {
        if emission.Type == "session.start" && String.IsNullOrEmpty(emission.AgentId) {
            throw EventEmissionException("Root session start is reserved for lifecycle activation.")
        }
    }

    private func RecordAndRelease(write WriteLockGuard, emission EventEmission, receipt EventEmission?,
                                  token CancellationToken, ref reservation PublicationTicket?, prompt PromptPublication?)
                                  (RecordedSessionEvent, []RecordedSessionEvent) {
        using let held = write
        let (record, batch) = RecordUnderWrite(emission, receipt, token, ref reservation, prompt: prompt)
        return (record!!, batch)
    }

    // Prepare the queue change under the same writer that sequences the resulting event.
    // Applying it only after event preparation succeeds keeps failed admissions invisible.
    internal async func ChangePendingMessagesAsync[T](prepare Func[PendingMessageChange[T]], token CancellationToken) Task[T] {
        RejectListenerReentry()
        using let admission = if admit == nil { nil } else { admit() ?? throw ObjectDisposedException(nameof(SessionEventCore)) }
        using let owner = LockOwnerScope.Enter()
        let write = await writeLock.AcquireWriteAsync("change pending messages", token).ConfigureAwait(false)
        var reservation PublicationTicket? = nil
        try {
            let (result, batch) = StagePendingMessages(write, prepare, token, ref reservation)
            if let ticket = reservation { ticket.Release(batch) }
            return result
        } finally {
            reservation?.Dispose()
        }
    }

    private func StagePendingMessages[T](write WriteLockGuard, prepare Func[PendingMessageChange[T]], token CancellationToken,
                                         ref reservation PublicationTicket?) (T, []RecordedSessionEvent) {
        using let held = write
        token.ThrowIfCancellationRequested()
        let change = prepare()
        if change.Apply == nil && change.TryApply == nil {
            return (change.Result, Array.Empty[RecordedSessionEvent]())
        }
        if change.SuppressPreview {
            lock publicationLock {
                token.ThrowIfCancellationRequested()
                if closed { throw ObjectDisposedException(nameof(SessionEventCore)) }
                let _ = change.Commit()
            }
            return (change.Result, Array.Empty[RecordedSessionEvent]())
        }
        let builder = PendingMessagesModifiedEventBuilder()
        let (_, batch) = RecordUnderWrite(EventEmission(builder.EventType, builder.BuildRawData(), true),
            nil, token, ref reservation, change.Commit)
        return (change.Result, batch)
    }

    private func RecordUnderWrite(emission EventEmission, receipt EventEmission?, token CancellationToken,
                                  ref reservation PublicationTicket?, tryApply Func[bool]? = nil, claim Func[Func[bool], bool]? = nil,
                                  prompt PromptPublication? = nil, terminal bool = false)
                                  (RecordedSessionEvent?, []RecordedSessionEvent) {
        token.ThrowIfCancellationRequested()
        lock publicationLock {
            if closed || sealedForShutdown { throw ObjectDisposedException(nameof(SessionEventCore)) }
            if !terminal && emission.Type == "session.shutdown" && String.IsNullOrEmpty(emission.AgentId) {
                throw EventEmissionException("Root session shutdown is reserved for lifecycle close.")
            }
            let trigger = Prepare(emission, prompt)
            let envelope = trigger.Envelope
            let existing = FindRecorded(envelope.Id)
            let parent = envelopes.LiveParent()
            envelopes.RequireLiveParent(trigger.Input, if existing == nil { parent } else { existing.ParentId })
            let rootIdle = trigger.Input.Type == "session.idle" && envelope.AgentId == nil
            let next = if rootIdle {
                Prepare(SettleFor(trigger.Input.Data))
            } else if receipt != nil { Prepare(receipt) } else { nil }
            var recordReceipt = false
            if next != nil {
                let prior = FindRecorded(next.Envelope.Id)
                let nextParent = if existing == nil && envelopes.CanParent(envelope) { envelope.Id } else { parent }
                envelopes.RequireLiveParent(next.Input, if prior != nil { prior.ParentId } else { nextParent })
                recordReceipt = prior == nil && next.Envelope.Id != envelope.Id
            }
            let count = if recordReceipt { 2L } else { 1L }
            if claim != nil && (existing != nil || !recordReceipt) { return (nil, []RecordedSessionEvent{}) }
            if existing != nil {
                modifiedAt = clock.GetUtcNow()
                return (existing, []RecordedSessionEvent{})
            }
            if ordinal > int64.MaxValue - count { throw OverflowException("Session event sequence exhausted.") }
            let projected = Project(ReadConversation(), trigger)
            let afterReceipt = if next != nil && recordReceipt { Project(projected, next) } else { projected }
            let ticket = sequencer.Reserve()
            reservation = ticket
            let timestamp = clock.GetUtcNow()
            let records = List[RecordedSessionEvent]()
            if rootIdle && recordReceipt && next != nil {
                // Stage both records before asking the drainer to claim its idle epoch.
                token.ThrowIfCancellationRequested()
                let commit Func[bool] = () -> {
                    BeforeIdleCommitForTest?.Invoke()
                    return TryCommitIdlePair(trigger, next, ticket, projected, afterReceipt, timestamp, records)
                }
                if claim != nil {
                    if !claim(commit) { return (nil, []RecordedSessionEvent{}) }
                } else if !commit() {
                    throw ObjectDisposedException(nameof(SessionEventCore))
                }
                NotifyRecorded(trigger, records[0])
                NotifyRecorded(next, records[1])
                return (records[0], records.ToArray())
            }
            BeforeEventCommitForTest?.Invoke(trigger.Input.Type)
            token.ThrowIfCancellationRequested()
            if tryApply?.Invoke() == false { return (nil, []RecordedSessionEvent{}) }
            modifiedAt = timestamp
            let record = Record(trigger, ticket, projected)
            if terminal { sealedForShutdown = true }
            records.Add(record)
            if next != nil && recordReceipt {
                records.Add(Record(next, ticket, afterReceipt))
            }
            return (record, records.ToArray())
        }
    }

    private func TryCommitIdlePair(idle Prepared, settlement Prepared, ticket PublicationTicket,
                                   projected ConversationProjection, afterReceipt ConversationProjection,
                                   timestamp DateTimeOffset, records List[RecordedSessionEvent]) bool {
        if let current = delivery {
            // Routing may take this gate to fence delivery. The writer never takes the routing lock here.
            lock current.IdleCommitGate {
                if current.HasFailed { return false }
                CommitIdlePair(idle, settlement, ticket, projected, afterReceipt, timestamp, records)
            }
        } else {
            CommitIdlePair(idle, settlement, ticket, projected, afterReceipt, timestamp, records)
        }
        return true
    }

    private func CommitIdlePair(idle Prepared, settlement Prepared, ticket PublicationTicket,
                                projected ConversationProjection, afterReceipt ConversationProjection,
                                timestamp DateTimeOffset, records List[RecordedSessionEvent]) {
        lock stateLock {
            modifiedAt = timestamp
            let idleOrdinal = ordinal + 1L
            let settlementOrdinal = idleOrdinal + 1L
            records.Add(StoreRecordLocked(idle, ticket, projected, idleOrdinal))
            if let pause = IdlePairPauseForTest {
                let (stored, resume) = pause
                let _ = stored.TrySetResult()
                resume.Wait()
            }
            records.Add(StoreRecordLocked(settlement, ticket, afterReceipt, settlementOrdinal))
            // Attachments seed their delivery ledgers without taking the state lock.
            Volatile.Write(ref ordinal, settlementOrdinal)
        }
    }

    private func Project(state ConversationProjection, prepared Prepared) ConversationProjection {
        try {
            return ConversationReducer.Apply(state, prepared.Envelope, rejectRenderedAttachments: true,
                userSlot: prepared.Input.UserSlot)
        }
        catch (error JsonException) { throw EventEmissionException("Cannot project event data.", error) }
        catch (error InvalidOperationException) { throw EventEmissionException("Cannot project event data.", error) }
    }

    private func Record(prepared Prepared, ticket PublicationTicket, projected ConversationProjection) RecordedSessionEvent {
        let input = prepared.Input
        let envelope = prepared.Envelope
        let nextOrdinal = ordinal + 1L
        if envelope.Type == Externalizer.SkillRef {
            if let id = ProjectionField.Text(envelope.Data, "contentId") {
                // A writer may address a body by its pre-redaction text. Rebind such a reference to the stored body
                // so the durable log resolves on its own; exact stored matches are never rewritten.
                if FindSkillBody(id, nextOrdinal) == nil {
                    if let alias = FindSkillAlias(id, nextOrdinal) {
                        if Externalizer.SkillContentLength(envelope.Data) == alias.OriginalLength {
                            let rebound = Externalizer.WithSkillReference(envelope.Data, SkillContentId(alias.Content),
                                alias.Content.Length)
                            // The inserted ID passes the same redaction as admitted payloads; a redacted ID fails closed.
                            envelope.Data = if let filter = redaction { filter.RedactJsonValues(rebound) } else { rebound }
                        }
                    }
                }
            }
            if envelope.Ephemeral != true {
                try { let _ = Externalizer.RequireSkillBody(envelope, id -> FindSkillBody(id, nextOrdinal)) }
                catch (error StructuredRequestException) { Report(error) }
            }
        }
        if envelope.AgentId == nil && input.Type == "user.message" {
            let messageId = EventEmissionFields.Text(input.Data, "messageId")
            if !String.IsNullOrEmpty(messageId) { completion.Accept(messageId) }
        }
        var record RecordedSessionEvent
        lock stateLock {
            record = StoreRecordLocked(prepared, ticket, projected, nextOrdinal)
            Volatile.Write(ref ordinal, nextOrdinal)
        }
        NotifyRecorded(prepared, record)
        return record
    }

    private func StoreRecordLocked(prepared Prepared, ticket PublicationTicket,
                                   projected ConversationProjection, recordOrdinal int64) RecordedSessionEvent {
        let input = prepared.Input
        let envelope = prepared.Envelope
        envelopes.AdmitLive(envelope)
        let assets = if Externalizer.CarriesAssets(envelope.Type) { projected.BinaryAssets } else { nil }
        let prior = workingConversation ?? conversation
        let dropped = if envelope.AgentId == nil && envelope.Type == "abort" { projected.AbortDropped }
            else if prior.AbortPending { Math.Max(0, projected.AbortDropped - prior.AbortDropped) } else { 0 }
        let record = RecordedSessionEvent(key, recordOrdinal, envelope, ticket, prepared.Controls, assets,
            input.ResumeReplyConnection, input.ExternalToolReply, dropped)
        latestLiveTimestamp = record.Timestamp
        if recordOrdinal == 1L && record.Type == "session.start" {
            detachedForListing = ProjectionField.Text(envelope.Data, "detachedFromSpawningParentSessionId") != nil
        }
        if record.AgentId == nil && record.Type is ("tool.execution_start" or "tool.execution_complete") {
            if let id = ProjectionField.Text(envelope.Data, "toolCallId") {
                activity?.ObserveTool(record.Type, id, ProjectionField.Text(envelope.Data, "toolName"))
            }
        }
        if record.AgentId == nil && record.Type == "session.idle" { activity?.ClearTools() }
        if record.Type == "assistant.usage" { shutdownMetrics.Observe(envelope.Data) }
        if record.Ephemeral {
            if ephemeralEvents.Count == EventCoreLimits.BroadcastCapacity {
                let evicted = ephemeralEvents.Dequeue()
                evictedThrough = evicted.Ordinal
                if evicted.Publication.IsCompleted { let _ = ephemeralById.Remove(evicted.Id) }
            }
            ephemeralEvents.Enqueue(record)
            ephemeralById[record.Id] = record
        } else {
            positions.Add(record.Id, durable.Count)
            durable.Add(record)
            if record.Type == "user.message" && record.AgentId == nil && !sawRootUserMessage {
                sawRootUserMessage = true
                if let content = ProjectionField.Text(envelope.Data, "content") {
                    if let summary = ListingSummary(content) {
                        listingSummary = redaction?.Redact(summary) ?? summary
                    }
                }
            }
            if record.Type is not ("session.start" or "session.resume" or "session.info" or "session.model_change" or
                "session.shutdown" or "system.message" or "session.holder_registered" or "session.run_settled" or
                "session.usage_checkpoint") { hasListingContent = true }
            if record.Type is "skill.invoked" or "skill.context_delivered" {
                if let body = ProjectionField.Text(envelope.Data, "content") {
                    let original = ProjectionField.Text(input.Data, "content") ?? body
                    let inline = InlineSkillBody(record.Ordinal, body, original.Length)
                    let _ = skillBodies.TryAdd(SkillContentId(body), inline)
                    if original != body { let _ = skillAliases.TryAdd(SkillContentId(original), inline) }
                }
            }
            if workingConversation != nil { workingConversation = projected }
            else { conversation = projected }
        }
        return record
    }

    private func NotifyRecorded(prepared Prepared, record RecordedSessionEvent) {
        let input = prepared.Input
        if record.AgentId == nil && input.Type == "user.message" &&
            EventEmissionFields.Text(input.Data, "delivery") == "steering" {
            lastSteeringMessageId = EventEmissionFields.Text(input.Data, "messageId")
        }
        completion.Observe(record, input.Data)
        if record.AgentId == nil && record.Type == "abort" &&
            ProjectionField.Text(input.Data, "reason") is ("user_initiated" or "user_abort") {
            completion.AbortBackground(record)
        }
        if record.AbortDropped != 0 {
            try {
                abortDiagnostic?.Invoke("abort repair dropped tool results",
                    EventEmissionFields.Payload(Dictionary[string, JsonElement]{
                        ["dropped"] = JsonElement.Parse(record.AbortDropped.ToString(CultureInfo.InvariantCulture),
                            JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
                    }))
            } catch (error Exception) { Report(error) }
        }
        Notify(trackCompletion, record)
        for listener in listeners { Notify(listener, record) }
        broadcast.Offer(record)
        Notify(applyProjection, record)
    }

    private func FindRecorded(id string) RecordedSessionEvent? {
        lock stateLock {
            if positions.TryGetValue(id, out let position) { return durable[position] }
            if !ephemeralById.TryGetValue(id, out let record) { return nil }
            if record.Ordinal > evictedThrough || !record.Publication.IsCompleted { return record }
            return nil
        }
    }

    private func RetireEvicted(records []RecordedSessionEvent) {
        lock stateLock {
            for record in records {
                if record.Ephemeral && record.Ordinal <= evictedThrough &&
                    ephemeralById.TryGetValue(record.Id, out let indexed) && Object.ReferenceEquals(record, indexed) {
                    let _ = ephemeralById.Remove(record.Id)
                }
            }
        }
    }

    private func Prepare(emission EventEmission, prompt PromptPublication? = nil) Prepared {
        if String.IsNullOrEmpty(emission.Type) || emission.Data.ValueKind != JsonValueKind.Object {
            throw EventEmissionException("Expected a non-empty event type and object data.")
        }
        try {
            if SessionEventRecordValidator.IsKnownType(emission.Type) &&
                ContractValidation.HasDuplicateMembers(emission.Data, ContractWire.EventNestingLimit) {
                throw EventEmissionException("Duplicate object member in event payload.")
            }
            let (processed, controls) = Preprocess(emission)
            var input = processed with { Data = stamp?.Invoke(processed) ?? processed.Data }
            if input.Data.ValueKind != JsonValueKind.Object { throw EventEmissionException("Expected an object in event data.") }
            let ephemeral = if input.UseExplicitDurability { input.Ephemeral }
                else { EventEmissionFields.Ephemeral(input.Type, input.Data, input.Ephemeral) }
            let envelope = envelopes.PrepareLive(input with { Ephemeral = ephemeral })
            let matcher = redaction?.Snapshot()
            if prompt != nil {
                // Render from unescaped inputs at the same boundary and with the same matcher as event filtering.
                envelope.Data = prompt.Render(envelope.Data, matcher)
                input = input with { Data = envelope.Data }
            }
            if matcher != nil {
                let original = envelope.Data
                if input.Type == "assistant.usage" {
                    envelope.Data = ModelUsageObservation.RedactPayload(original, redaction!!, matcher)
                } else {
                    let trusted = if input.Type == "model.call_failure" { "responseOrigin" }
                        else if prompt != nil { "role" } else { nil }
                    let redacted = redaction!!.RedactJsonValues(original, matcher, trusted)
                    envelope.Data = switch input.Type {
                        case "assistant.message": AnthropicResponse.KeepSafeReplay(original, redacted)
                        case "user.message": AttachmentIntake.RenderRedactedPaths(original, redacted, redaction!!, matcher)
                        default: redacted
                    }
                }
            }
            if matcher != nil || prompt != nil { EventEnvelopeWriter.RequirePayload(input.Type, envelope.Data, "data") }
            return Prepared(input, envelope, controls)
        } catch (error ArgumentException) {
            if error is EventEmissionException { rethrow }
            throw EventEmissionException("Invalid event envelope or data.", error)
        } catch (error JsonException) {
            throw EventEmissionException("Invalid event data.", error)
        }
    }

    private func RedactAssistantChunks(chunks IReadOnlyList[EventEmission]) IReadOnlyList[EventEmission] {
        if chunks.Count < 2 || redaction == nil { return chunks }
        let matcher = redaction.Snapshot()
        let content = string.Concat(chunks.Select(chunk -> ProjectionField.Text(chunk.Data, "content")))
        let reasoning = string.Concat(chunks.Select(chunk -> ProjectionField.Text(chunk.Data, "reasoningText")))
        let safeContent = matcher.RedactText(content, true)
        let safeReasoning = matcher.RedactText(reasoning, true)
        if safeContent == content && safeReasoning == reasoning { return chunks }

        // A replacement can straddle chunks. Keep the safe joined channel once;
        // no original replay payload can describe the rewritten chunks.
        let safe = List[EventEmission](chunks.Count)
        for i in 0 ... chunks.Count {
            let chunk = chunks[i]
            let members = List[KeyValuePair[string, string?]]{
                KeyValuePair[string, string?]("reasoningBlocks", nil),
                KeyValuePair[string, string?]("reasoningOpaque", nil),
                KeyValuePair[string, string?]("encryptedContent", nil),
                KeyValuePair[string, string?]("serverTools", nil)
            }
            if safeContent != content {
                members.Add(KeyValuePair[string, string?]("content",
                    EventEmissionFields.StringValue(if i == 0 { safeContent } else { "" }).GetRawText()))
            }
            if safeReasoning != reasoning {
                members.Add(KeyValuePair[string, string?]("reasoningText",
                    if i == 0 { EventEmissionFields.StringValue(safeReasoning).GetRawText() } else { nil }))
            }
            safe.Add(chunk with { Data = ProviderRequestJson.RewriteMembers(chunk.Data, members.ToArray()) })
        }
        return safe.AsReadOnly()
    }

    private func SettleFor(idle JsonElement) EventEmission {
        let builder = SessionRunSettledEventBuilder()
        if idle.TryGetProperty("aborted", out let aborted) && aborted.ValueKind != JsonValueKind.Null {
            let _ = builder.WithAborted(aborted.GetBoolean())
        }
        let _ = builder.WithMode(EventEmissionFields.Text(idle, "mode"))
        return EventEmission(builder.EventType, builder.BuildRawData(), false)
    }

    internal func EmitAssistantIdleAsync(aborted bool?, token CancellationToken) Task[RecordedSessionEvent] ->
        EmitBuilderAsync(AssistantIdleEventBuilder().WithAborted(aborted), token)

    internal func EmitSessionIdleAsync(aborted bool?, mode string?, token CancellationToken) Task[RecordedSessionEvent] ->
        EmitBuilderAsync(SessionIdleEventBuilder().WithAborted(aborted).WithMode(mode), token)

    internal async func TryEmitSessionIdleAsync(aborted bool?, mode string?, claim Func[Func[bool], bool],
                                              token CancellationToken) Task[bool] {
        RejectListenerReentry()
        using let admission = if admit == nil { nil } else { admit() ?? throw ObjectDisposedException(nameof(SessionEventCore)) }
        let builder = SessionIdleEventBuilder().WithAborted(aborted).WithMode(mode)
        let emission = EventEmission(builder.EventType, builder.BuildRawData(), true)
        using let owner = LockOwnerScope.Enter()
        var reservation PublicationTicket? = nil
        try {
            var batch []RecordedSessionEvent
            {
                using let write = await writeLock.AcquireWriteAsync("settle session idle", token).ConfigureAwait(false)
                token.ThrowIfCancellationRequested()
                if admit == nil && !isCurrent() { return false }
                let (record, records) = RecordUnderWrite(emission, nil, token, ref reservation,
                    claim: commit -> (admit != nil || isCurrent()) && claim(commit))
                if record == nil { return false }
                batch = records
            }
            reservation!!.Release(batch)
            return true
        } finally {
            reservation?.Dispose()
        }
    }

    internal func EmitRunSettledAsync(aborted bool?, mode string?, cut bool?, token CancellationToken) Task[RecordedSessionEvent] ->
        EmitBuilderAsync(SessionRunSettledEventBuilder().WithAborted(aborted).WithMode(mode).WithCut(cut), token)

    internal func EmitErrorAsync(errorType string, message string, origin string?, token CancellationToken) Task[RecordedSessionEvent] ->
        EmitBuilderAsync(SessionErrorEventBuilder(SessionErrorType(errorType), message).WithOriginatingMessageId(origin), token)

    internal func EmitWarningAsync(warningType string, message string, origin string?, token CancellationToken) Task[RecordedSessionEvent] ->
        EmitBuilderAsync(SessionWarningEventBuilder(SessionWarningType(warningType), message).WithOriginatingMessageId(origin), token)

    internal func EmitInfoAsync(infoType string, message string, origin string?, token CancellationToken) Task[RecordedSessionEvent] ->
        EmitBuilderAsync(SessionInfoEventBuilder(SessionInfoType(infoType), message).WithOriginatingMessageId(origin), token)

    private func EmitBuilderAsync(builder SessionEventBuilder, token CancellationToken) Task[RecordedSessionEvent] ->
        EmitAsync(key.Id, EventEmission(builder.EventType, builder.BuildRawData(), if builder.IsAlwaysEphemeral { true } else { nil }), token)

    private func Preprocess(emission EventEmission) (EventEmission, UserMessageControls?) {
        let user = emission.Type == "user.message"
        let rootLifecycle = String.IsNullOrEmpty(emission.AgentId) &&
            emission.Type is "session.start" or "session.resume" or "session.model_change"
        if !user && !rootLifecycle { return (emission, nil) }
        let model = if rootLifecycle { emission.ResumeSelection ?? selection?.Invoke() } else { nil }
        if emission.Type == "session.model_change" && rootLifecycle && model?.Model == nil {
            throw EventEmissionException("Root model changes require authoritative session selection.")
        }
        let fields = Dictionary[string, JsonElement](StringComparer.Ordinal)
        for property in emission.Data.EnumerateObject() { fields[property.Name] = property.Value }
        var controls UserMessageControls? = nil
        if user {
            let origin = EventEmissionFields.Text(emission.Data, EventEmissionFields.OriginatingMessageId)
            let hadCount = fields.Remove(EventEmissionFields.ContinuationCount, out let count)
            let hadLease = fields.Remove(EventEmissionFields.ContinuationLease, out let lease)
            let hadOrigin = fields.Remove(EventEmissionFields.OriginatingMessageId)
            if hadCount || hadLease || hadOrigin {
                controls = UserMessageControls(if hadCount { count.Clone() } else { default(JsonElement) },
                    if hadLease { lease.Clone() } else { default(JsonElement) }, origin)
            }
            if String.IsNullOrEmpty(emission.AgentId) {
                if fields.TryGetValue("content", out let content) {
                    let _ = fields.TryAdd("transformedContent", content)
                }
                let _ = fields.TryAdd("supportedNativeDocumentMimeTypes", noPaths)
                let _ = fields.TryAdd("nativeDocumentPathFallbackPaths", noPaths)
            }
        }
        if rootLifecycle {
            for name in []string{"selectedModel", "newModel", "previousModel", "providerId", "previousProviderId",
                "reasoningEffort", "previousReasoningEffort", "reasoningEffortModel", "reasoningEffortManaged",
                "reasoningSummary", "previousReasoningSummary", "verbosity", "previousVerbosity",
                "contextTier", "contextTierManaged", "sessionWasActive"} {
                let _ = fields.Remove(name)
            }
        }
        if model != nil {
            Set(fields, if emission.Type == "session.model_change" { "newModel" } else { "selectedModel" }, model.Model)
            Set(fields, "providerId", model.ProviderId)
            Set(fields, "reasoningEffortModel", model.ReasoningEffortModel)
            Set(fields, "reasoningEffortManaged", model.ReasoningEffortManaged)
            Set(fields, "contextTierManaged", model.ContextTierManaged)
            Set(fields, "sessionWasActive", model.SessionWasActive)
            Set(fields, "reasoningEffort", model.ReasoningEffort)
            Set(fields, "reasoningSummary", model.ReasoningSummary)
            Set(fields, "verbosity", model.Verbosity)
            if model.ContextTier.ValueKind != JsonValueKind.Undefined { fields["contextTier"] = model.ContextTier }
        }
        if emission.JoinedActiveWork { Set(fields, "sessionWasActive", true) }
        return (emission with { Data = EventEmissionFields.Payload(fields) }, controls)
    }

    private func Set(fields Dictionary[string, JsonElement], name string, value string?) {
        if value == nil { let _ = fields.Remove(name) } else { fields[name] = EventEmissionFields.StringValue(value) }
    }

    private func Set(fields Dictionary[string, JsonElement], name string, value bool?) {
        if value == nil { let _ = fields.Remove(name) }
        else { fields[name] = JsonElement.Parse(if value.Value { "true" } else { "false" }) }
    }

    internal func WaitForMessageAsync(messageId string, token CancellationToken) Task[RecordedSessionEvent] ->
        completion.WaitAsync(messageId, token)

    // Send admission registers the minted ID before exposing work to the queue.
    internal func AcceptMessage(messageId string, autopilotOwned bool = false) -> completion.Accept(messageId, autopilotOwned)

    internal func WatchMessage(messageId string) Task[MessageCompletion] -> completion.Watch(messageId)
    internal func RemoveMessageWatch(messageId string) -> completion.Remove(messageId)
    internal func MessageAtClose(messageId string) MessageCompletion -> completion.AtClose(messageId)
    internal prop HasBackgroundMessages bool -> completion.HasBackground

    internal func ModifiedAt() DateTimeOffset {
        lock publicationLock { return modifiedAt }
    }

    internal func LastDurableTimestamp() string? {
        lock stateLock { return if durable.Count == 0 { nil } else { durable[durable.Count - 1].Timestamp } }
    }

    internal func ListingJournal() ListingJournalState {
        lock stateLock {
            return ListingJournalState(latestLiveTimestamp,
                if durable.Count == 0 { nil } else { durable[durable.Count - 1].Timestamp },
                hasListingContent, detachedForListing, listingSummary)
        }
    }

    internal async func CaptureListingAsync[T](read Func[ListingJournalState, T], token CancellationToken) Task[T] {
        using let owner = LockOwnerScope.Enter()
        using let held = await writeLock.AcquireReadAsync(token).ConfigureAwait(false)
        return read(ListingJournal())
    }

    internal func DurableEventCount() int64 {
        lock stateLock { return int64(durable.Count) }
    }

    internal func CaptureResumeBaseline() (int64, int64) {
        lock stateLock { return (ordinal, int64(durable.Count)) }
    }

    internal func LastSteeringMessageId() string? {
        lock publicationLock { return lastSteeringMessageId }
    }

    internal func TailEphemeral() []RecordedSessionEvent {
        lock stateLock { return ephemeralEvents.ToArray() }
    }

    internal func Read(after string?, limit int32) []RecordedSessionEvent {
        ArgumentOutOfRangeException.ThrowIfNegative(limit)
        lock stateLock {
            var start = 0
            if after != nil {
                if !positions.TryGetValue(after, out let position) { throw KeyNotFoundException() }
                start = position + 1
            }
            return durable.GetRange(start, Math.Min(limit, durable.Count - start)).ToArray()
        }
    }

    internal func ReadPublicHistory(token CancellationToken = default(CancellationToken)) []SessionEventEnvelope {
        let events = List[SessionEventEnvelope]()
        for record in Read(nil, int32.MaxValue) {
            token.ThrowIfCancellationRequested()
            if let projected = externalizer.History(record.Snapshot(), id -> FindSkillBody(id, record.Ordinal), record.Assets) {
                events.Add(projected)
            }
        }
        return events.ToArray()
    }

    private func FindSkillBody(id string, before int64) string? -> FindInline(skillBodies, id, before)?.Content

    private func FindSkillAlias(id string, before int64) InlineSkillBody? -> FindInline(skillAliases, id, before)

    private func FindInline(index Dictionary[string, InlineSkillBody], id string, before int64) InlineSkillBody? {
        lock stateLock {
            return if index.TryGetValue(id, out let body) && body.Ordinal < before { body } else { nil }
        }
    }

    internal func Tail(limit int32) []RecordedSessionEvent {
        ArgumentOutOfRangeException.ThrowIfNegative(limit)
        lock stateLock {
            let count = Math.Min(limit, durable.Count)
            return durable.GetRange(durable.Count - count, count).ToArray()
        }
    }

    internal func Listen(listener Action[RecordedSessionEvent]) IDisposable {
        RejectListenerReentry()
        lock publicationLock {
            if closed { throw ObjectDisposedException(nameof(SessionEventCore)) }
            let registration = EventListener(() -> RemoveListener(listener))
            listeners.Add(listener)
            return registration
        }
    }

    internal func SubscribeBroadcast() BroadcastEventSubscription {
        RejectListenerReentry()
        lock publicationLock { return broadcast.Subscribe(ordinal) }
    }

    internal func SubscribeRecorded() EventSubscription -> sequencer.Subscribe()

    internal func SubscribeForGoldenTest() ([]RecordedSessionEvent, EventSubscription) {
        RejectListenerReentry()
        lock publicationLock {
            if closed { throw ObjectDisposedException(nameof(SessionEventCore)) }
            return (durable.ToArray(), sequencer.Subscribe(ordinal))
        }
    }

    internal func SubscribeTyped(eventType string = "*", includeSubAgents bool? = nil,
                                 afterSnapshotForTest Action[object]? = nil) TypedEventSubscription {
        RejectListenerReentry()
        ArgumentException.ThrowIfNullOrWhiteSpace(eventType)
        let filter = EventFilter(eventType, includeSubAgents)
        lock publicationLock {
            if closed { throw ObjectDisposedException(nameof(SessionEventCore)) }
            // Recorded events up to this ordinal are already in the durable
            // snapshot or were ephemeral, even if their tickets haven't published.
            let snapshot = durable.Where(filter.Matches).ToArray()
            afterSnapshotForTest?.Invoke(publicationLock)
            return TypedEventSubscription(snapshot, sequencer.SubscribeTyped(ordinal, filter))
        }
    }

    internal func SubscribeHandler(eventType string, target EventHandlerTarget, includeSubAgents bool? = nil,
                                   hostOwnerToken string? = nil) HandlerEventSubscription {
        RejectListenerReentry()
        ArgumentException.ThrowIfNullOrWhiteSpace(eventType)
        let filter = EventFilter(eventType, includeSubAgents)
        lock publicationLock {
            if closed { throw ObjectDisposedException(nameof(SessionEventCore)) }
            if handlerNumber == int64.MaxValue { throw OverflowException("Session event handler sequence exhausted.") }
            handlerNumber++
            let handle = "event-handler-" + handlerNumber.ToString(CultureInfo.InvariantCulture)
            return HandlerEventSubscription(handle, eventType, filter.IncludeSubAgents, target, hostOwnerToken,
                sequencer.Subscribe(ordinal, filter))
        }
    }

    internal func DrainAsync() Task -> sequencer.DrainAsync()

    internal prop LastRecordedSequence int64 -> Volatile.Read(in ordinal)

    internal func ExternalizeLive(record RecordedSessionEvent) SessionEventEnvelope? ->
        externalizer.Live(record.Snapshot(), Report, id -> FindSkillBody(id, record.Ordinal), record.Assets)

    // Transport supplies the actual round trip. No emitter waits for this
    // consumer; every invocation completes before the next one starts.
    internal func StartDetachedHostDelivery(tasks OwnedTaskScope,
                                            deliver Func[ExternalizedSessionEvent, CancellationToken, Task]) OwnedTaskHandle {
        if Interlocked.Exchange(ref hostDeliveryStarted, 1) != 0 {
            throw InvalidOperationException("Detached host delivery already started.")
        }
        let subscription = SubscribeRecorded()
        try {
            return tasks.Spawn(token -> DeliverHostAsync(subscription, deliver, token))
        } catch {
            subscription.Dispose()
            rethrow
        }
    }

    public func Dispose() {
        RejectListenerReentry()
        lock publicationLock {
            closed = true
            completion.Dispose()
            listeners.Clear()
            broadcast.Close()
            sequencer.Dispose()
        }
    }

    private async func DeliverHostAsync(subscription EventSubscription,
                                      deliver Func[ExternalizedSessionEvent, CancellationToken, Task],
                                      token CancellationToken) Task {
        using let lifetime = subscription
        let reader = subscription.Reader
        while await reader.WaitToReadAsync(token).ConfigureAwait(false) {
            while reader.TryRead(out let record) {
                token.ThrowIfCancellationRequested()
                if !isCurrent() { return }
                await DeliverOneAsync(record, deliver, token).ConfigureAwait(false)
            }
        }
    }

    private async func DeliverOneAsync(record RecordedSessionEvent,
                                       deliver Func[ExternalizedSessionEvent, CancellationToken, Task],
                                       token CancellationToken) Task {
        try {
            if let projected = ExternalizeLive(record) {
                await deliver(ExternalizedSessionEvent(record.Ordinal, projected), token).ConfigureAwait(false)
            }
        } catch (error Exception) {
            if token.IsCancellationRequested { rethrow }
            Report(error)
        }
    }

    private func Notify(listener Action[RecordedSessionEvent]?, record RecordedSessionEvent) {
        try { listener?.Invoke(record) } catch (error Exception) { Report(error) }
    }

    private func Report(error Exception) {
        try { reportFault?.Invoke(error) } catch (Exception) {}
    }

    private func RejectListenerReentry() {
        if Monitor.IsEntered(publicationLock) { throw InvalidOperationException("Event listeners cannot reenter the event core.") }
    }

    private func RemoveListener(listener Action[RecordedSessionEvent]) {
        RejectListenerReentry()
        lock publicationLock { let _ = listeners.Remove(listener) }
    }

    private class EventListener(remove Action) : IDisposable {
        private var unregister Action? = remove
        public func Dispose() { Interlocked.Exchange(ref unregister, nil)?.Invoke() }
    }
}
