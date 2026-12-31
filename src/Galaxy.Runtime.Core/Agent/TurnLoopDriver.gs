package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Network
import Galaxy.Base.Strings
import Galaxy.Base.Tools
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Linq
import System.Runtime.ExceptionServices
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal data class TurnRunWork(Config TurnLoopConfig, Model IModelClient, Continuation ContinuationState,
                                OnChunk Func[StreamingChunk, ValueTask]? = nil,
                                FinishAttempt Func[TurnAttemptContext, ModelAttemptResult, Task[ModelAttemptResult]]? = nil,
                                Settle Func[RunResult, Task]? = nil,
                                InteractionId string? = nil, AgentMode string? = nil, Effort string? = nil,
                                AgentId string? = nil, ParentToolCallId string? = nil, ContinuationRun bool = false,
                                OriginatingMessageId string? = nil, Input FifoWork? = nil,
                                Kind RunKind? = nil, ClaimAutopilot Func[bool]? = nil,
                                ShellStartHints Func[TurnAttemptContext, JsonElement, ToolExecutionShellInfo?]? = nil)

internal enum RunKind { Message, Messages, Notification, Continuation, ResumePending, Recovery }

internal abstract class RunResult(continuation ContinuationState, outcome RunOutcome) {
    internal let Continuation ContinuationState = continuation
    internal let Outcome RunOutcome = outcome
    internal func ToDrainStep(salvagedUserPromptOrder int64? = nil) DrainStep ->
        DrainStep.TurnCompleted(salvagedUserPromptOrder, Outcome, (this as Failed)?.WaitFailure)

    internal sealed class Completed(flags TurnResultFlags, continuation ContinuationState, outcome RunOutcome? = nil,
                                    terminalTool bool = false)
        : RunResult(continuation, outcome ?? RunOutcome()) {
        internal let Flags TurnResultFlags = flags
        internal let TerminalTool bool = terminalTool
    }
    internal sealed class Failed(failure FailedRun, message string, continuation ContinuationState, outcome RunOutcome,
                                 waitFailure MessageCompletionException? = nil)
        : RunResult(continuation, outcome) {
        internal let Failure FailedRun = failure
        internal let Message string = message
        internal let WaitFailure MessageCompletionException? = waitFailure
    }
}

internal abstract class QueueDrainResult {
    internal sealed class Busy : QueueDrainResult {}
    internal sealed class Drained(runs ImmutableArray[RunResult]) : QueueDrainResult {
        internal let Runs ImmutableArray[RunResult] = runs
    }
    internal sealed class Aborted(runs ImmutableArray[RunResult]) : QueueDrainResult {
        internal let Runs ImmutableArray[RunResult] = runs
    }
}

internal sealed class TurnLoopDriver(events SessionEventCore, cancellation SessionTurnCancellation, clock TimeProvider,
                                    promptInputs Func[TurnRunWork, FeatureFlagSnapshot?, PromptCapture?, PromptCapture]? = nil,
                                    flags SessionFeatureFlags? = nil, userMessages UserMessagePreparation? = nil,
                                    activity SessionActivity? = nil,
                                   prepareDispatch Func[TurnAttemptContext, ModelAttemptResult, SessionEventCore.RunWriter,
                                                        string?, CancellationToken, Task[ModelAttemptResult]]? = nil,
                                    readMode Func[string]? = nil, clearPending Func[Task]? = nil,
                                    readModel Func[ModelIdentity?]? = nil,
                                    finalHistory Func[ModelIdentity?, RunHistoryShape?]? = nil,
                                    capturePromptAsync Func[TurnRunWork, FeatureFlagSnapshot?, PromptCapture?, CancellationToken, Task[PromptCapture]]? = nil,
                                    toolPhase ITurnToolPhase? = nil,
                                    invokeTool Func[TurnAttemptContext, TurnToolCall, SessionEventCore.RunWriter,
                                        CancellationToken, Task[TurnToolEffect]]? = nil,
                                    steering SessionQueue? = nil,
                                    readEffort Func[string?]? = nil,
                                    largeOutput Func[TurnAttemptContext, ITurnToolOutputProcessor?]? = nil,
                                    readSummary Func[string?]? = nil) {
    private data class PreparedRun(Capture PromptCapture?, Prompt PreparedPromptContext?, Skip bool = false)

    private sealed class RunFrame(context AsyncLocal[RunFrame?], parent RunFrame?) : IDisposable {
        private var active int32 = 1
        internal var TurnEnd EventEmission?
        internal var TerminalError EventEmission?
        internal var FailSendWait bool
        internal var ReplayDecision ReplayDecisionTag?

        internal func SetClientTurnId(id string?) { ReplayDecision = if id == nil { nil } else { ReplayDecisionTag(id) } }
        internal prop Parent RunFrame? -> parent
        internal prop IsActive bool -> Volatile.Read(in active) != 0

        public func Dispose() {
            Volatile.Write(ref active, 0)
            context.Value = parent
        }
    }

    private let activeRun AsyncLocal[RunFrame?] = AsyncLocal[RunFrame?]()
    internal var RunEndBoundaryForTest Func[bool, Task]? = nil
    internal var SetupTokenForTest Action[CancellationToken]? = nil
    private let queue Channel[TurnRunWork] = Channel.CreateUnbounded[TurnRunWork](UnboundedChannelOptions{
        SingleReader: true, AllowSynchronousContinuations: false
    })
    private var draining int32
    internal var BeforeFinishAttemptForTest Action[AttemptOutcome]? = nil
    // The running turn's client turn ID; consumed steering hands it over.
    internal prop RunClientTurnId string? -> activeRun.Value?.ReplayDecision?.ClientTurnId
    private let promptCache PreparedPromptCache = PreparedPromptCache()
    private let preparation UserMessagePreparation = userMessages ?? UserMessagePreparation(clock)

    internal func TryEnqueue(work TurnRunWork) bool -> queue.Writer.TryWrite(work)
    internal func StopAccepting() { let _ = queue.Writer.TryComplete() }

    internal func ThrowIfReentrantClose() {
        var frame = activeRun.Value
        while frame != nil {
            if frame.IsActive {
                throw InvalidOperationException("Cannot await session close from its active turn. Use Dispose() instead.")
            }
            frame = frame.Parent
        }
    }

    internal async func DrainQueueAsync() Task[QueueDrainResult] {
        if Interlocked.CompareExchange(ref draining, 1, 0) != 0 { return QueueDrainResult.Busy() }
        let results = ImmutableArray.CreateBuilder[RunResult]()
        try {
            while queue.Reader.TryRead(out let work) {
                let pending = RunQueuedAsync(work)
                let completed = await pending.ConfigureAwait(false)
                if completed == nil { break }
                let result = completed
                results.Add(result)
                if let failed = result as RunResult.Failed {
                    if failed.Failure is FailedRun.AbortedRun { return QueueDrainResult.Aborted(results.ToImmutable()) }
                }
            }
            return QueueDrainResult.Drained(results.ToImmutable())
        } finally {
            Volatile.Write(ref draining, 0)
        }
    }

    private async func RunQueuedAsync(work TurnRunWork) Task[RunResult?] {
        using let writer = events.AdmitRun()
        if writer == nil { return nil }
        using let run = cancellation.TryBeginRun()
        if run == nil { return nil }
        return await RunAdmittedAsync(work, run, writer).ConfigureAwait(false)
    }

    internal async func RunAsync(work TurnRunWork, run RunCancellation) Task[RunResult] {
        using let writer = events.AdmitRun() ?? throw ObjectDisposedException(nameof(SessionEventCore))
        return await RunAdmittedAsync(work, run, writer).ConfigureAwait(false)
    }

    private async func RunAdmittedAsync(work TurnRunWork, run RunCancellation,
                                       writer SessionEventCore.RunWriter) Task[RunResult] {
        let reservationToken = work.Input?.SetupToken ?? CancellationToken.None
        if work.ClaimAutopilot?.Invoke() == false {
            if cancellation.FinishRun(run, reservationToken) { return CancelledRun(work.Continuation) }
            return RunResult.Completed(TurnResultFlags(false, false), work.Continuation,
                RunOutcome(TerminalReason: "autopilot_retired"))
        }
        using let frame = RunFrame(activeRun, activeRun.Value)
        activeRun.Value = frame
        let configured = ConfigureRun(work)
        let root = string.IsNullOrEmpty(configured.AgentId)
        frame.SetClientTurnId((configured.Input?.Item as FifoItem.Messages)?.TurnClientTurnId ??
            configured.Input?.TurnOptions?.ClientTurnId)
        if root { await writer.EmitAsync(RunStart(configured)).ConfigureAwait(false) }
        using let setup = TurnCancellationSignal()
        using let mainLink = setup.Link(run.MainToken)
        using let reservationLink = setup.Link(reservationToken)
        SetupTokenForTest?.Invoke(setup.Token)
        var result RunResult? = nil
        var fault ExceptionDispatchInfo? = nil
        try {
            let completed = await RunWithHistoryAsync(configured, root, run, writer, setup.Token).ConfigureAwait(false)
            let settled = if setup.Token.IsCancellationRequested { PreferCancellation(completed, writer) } else { completed }
            result = settled
            if let settle = configured.Settle { await settle(settled).ConfigureAwait(false) }
            if !setup.Token.IsCancellationRequested && (settled as RunResult.Completed)?.Flags.UserHalted == true {
                if let clear = clearPending { await clear().ConfigureAwait(false) }
                while queue.Reader.TryRead(out _) {}
            }
        } catch (error Exception) {
            fault = ExceptionDispatchInfo.Capture(error)
        }
        var suppressed = false
        let finish Func[string] = () -> {
            if cancellation.FinishRun(run, reservationToken) {
                suppressed = (fault != nil && fault.SourceException is not OperationCanceledException) ||
                    (result is RunResult.Failed failure && failure.Failure is not FailedRun.AbortedRun)
                if (result as RunResult.Failed)?.Failure is not FailedRun.AbortedRun {
                    result = CancelledRun(result?.Continuation ?? configured.Continuation)
                }
                fault = nil
            }
            if fault != nil { return "failed" }
            return switch result {
                case done is RunResult.Completed: if done.Flags.UserHalted { "halted" } else { "completed" }
                case failed is RunResult.Failed when failed.Failure is FailedRun.AbortedRun: "aborted"
                default: "failed"
            }
        }
        if let boundary = RunEndBoundaryForTest { await boundary(false).ConfigureAwait(false) }
        let terminalError = await writer.EmitRunEndAsync(if root { configured.OriginatingMessageId } else { nil },
            finish, frame.TurnEnd, frame.TerminalError).ConfigureAwait(false)
        if frame.FailSendWait && terminalError != nil && result is RunResult.Failed failed {
            let message = EventEmissionFields.Text(terminalError.Snapshot().Data, "message") ?? failed.Message
            result = RunResult.Failed(failed.Failure, failed.Message, failed.Continuation, failed.Outcome,
                MessageCompletionException(message, terminalError.Id))
        }
        if let boundary = RunEndBoundaryForTest { await boundary(true).ConfigureAwait(false) }
        if suppressed { writer.ReportSuppressedRunFailure() }
        fault?.Throw()
        return result!!
    }

    private async func RunWithHistoryAsync(work TurnRunWork, root bool, cancellation RunCancellation,
                                          writer SessionEventCore.RunWriter,
                                          setupToken CancellationToken) Task[RunResult] {
        using let owner = LockOwnerScope.Enter()
        var history ReadLockGuard? = nil
        if root {
            try {
                let pending = writer.AcquireHistoryAsync(setupToken)
                history = await pending.ConfigureAwait(false)
            } catch (OperationCanceledException) {
                if !setupToken.IsCancellationRequested { rethrow }
                return CancelledRun(work.Continuation)
            }
        }
        using let lease = history
        using let conversation = if root { writer.BeginConversation(work.InteractionId) } else { nil }
        let initialModel = readModel?.Invoke()
        var result = await TurnLoopAsync(work, cancellation, writer, conversation, setupToken).ConfigureAwait(false)
        if let lane = steering {
            if root { let _ = await lane.ClearInFlightSteeringAsync(CancellationToken.None).ConfigureAwait(false) }
        }
        if setupToken.IsCancellationRequested { result = PreferCancellation(result, writer) }
        conversation?.Persist((result as RunResult.Completed)?.TerminalTool == true, finalHistory?.Invoke(initialModel))
        return result
    }

    private func RunStart(work TurnRunWork) EventEmission {
        let kind = work.Kind ?? (switch work.Input?.Item {
            case FifoItem.ResumePending: RunKind.ResumePending
            case _ when work.ContinuationRun: RunKind.Continuation
            case FifoItem.Messages: RunKind.Messages
            default: RunKind.Message
        })
        let name = if kind == RunKind.ResumePending { "resume_pending" } else { kind.ToString().ToLowerInvariant() }
        return EventEmission("session.run_started", EventEmissionFields.Payload(Dictionary[string, JsonElement]{
            ["originatingMessageId"] = EventEmissionFields.StringValue(work.OriginatingMessageId!!),
            ["interactionId"] = EventEmissionFields.StringValue(work.InteractionId!!),
            ["kind"] = EventEmissionFields.StringValue(name)
        }))
    }

    private func CancelledRun(state ContinuationState) RunResult.Failed {
        let abort = AttemptOutcome.UserAbort(nil, InterfaceStrings.Format(StringKeys.S05_006), TurnCancellationSource.Main)
        let message = AbortMessage(abort)
        return RunResult.Failed(FailedRun.AbortedRun(abort), message, state,
            TerminalErrorPlanner.Plan(TerminalErrorPlanner.FromAttempt(abort, message)).Outcome)
    }

    private func PreferCancellation(result RunResult, writer SessionEventCore.RunWriter) RunResult {
        if let failure = result as RunResult.Failed {
            if failure.Failure is FailedRun.AbortedRun { return result }
            writer.ReportSuppressedRunFailure()
        }
        return CancelledRun(result.Continuation)
    }

    private async func TurnLoopAsync(runWork TurnRunWork, cancellation RunCancellation,
                                    writer SessionEventCore.RunWriter,
                                    conversation SessionEventCore.RunConversation?,
                                    setupToken CancellationToken) Task[RunResult] {
        let flagSnapshot = flags?.Snapshot()
        var work = runWork
        var number = work.Config.FirstTurn
        let progress = RunStreamProgress()
        var state = work.Continuation
        let identity = UserMessageRunIdentity(work.InteractionId!!, Guid.NewGuid().ToString("D"))
        let origin = ModelCallOrigin(events.SessionId, work.AgentId, identity.InteractionId, identity.AgentTaskId)
        var phase = if !string.IsNullOrEmpty(work.AgentId) { "subagent" } else if work.ContinuationRun || work.Kind == RunKind.Recovery {
            "continuation"
        } else { "turnStart" }
        var preparedRun PreparedRun
        try {
            let pendingPreparation = PrepareRunAsync(work, identity, flagSnapshot, writer, conversation, origin, phase, progress,
                setupToken)
            preparedRun = await pendingPreparation.ConfigureAwait(false)
            setupToken.ThrowIfCancellationRequested()
        } catch (error Exception) {
            if setupToken.IsCancellationRequested && error is not OperationCanceledException {
                writer.ReportSuppressedRunFailure()
            }
            return FinishPreparationFailure(work, setupToken.IsCancellationRequested, (error as McpDiscoveryChurnException)?.Message)
        }
        if preparedRun.Skip { return RunResult.Completed(TurnResultFlags(false, false), state) }
        if let missing = MissingRequiredTool(work.Input?.Item, preparedRun.Prompt?.Surface) {
            return FinishPreparationFailure(work, setupToken.IsCancellationRequested,
                "Required tool '$missing' is not available.", failSendWait: true)
        }
        let captured = preparedRun.Capture
        let model = captured?.Model
        if work.Config.Model == nil && model != nil {
            work = work with { Config = work.Config with { Model = model.SelectionId } }
        }
        if work.ContinuationRun && work.Effort == nil {
            work = work with { Effort = conversation?.ContinuationEffort(model?.WireModel ?? work.Config.Model) }
        }
        // Without a per-send effort, a root run uses the session's reasoning effort.
        if work.Effort == nil && work.AgentId == nil {
            if let read = readEffort { work = work with { Effort = read() } }
        }
        var prompt = preparedRun.Prompt
        let refresh Func[CancellationToken, Task[PreparedPromptContext]]? = if captured == nil { nil } else {
            token -> RefreshPromptAsync(work, flagSnapshot, captured, writer, token)
        }
        let finalizeTools Func[TurnAttemptContext, CancellationToken, Task]? = if refresh == nil { nil } else {
            async (context, token) -> {
                let refreshed = await refresh(token).ConfigureAwait(false)
                let priorTools = context.PreparedPrompt?.Tools ?? default(JsonElement)
                let nextTools = refreshed.Tools ?? default(JsonElement)
                if !OpaqueJsonEquality.Same(priorTools, nextTools) {
                    await writer.AnnounceToolRefreshAsync(context.BoundModel?.SelectionId ?? "", work.AgentId,
                        context.PreparedPrompt?.ExternalToolUpdate, refreshed.ExternalToolUpdate, token)
                        .ConfigureAwait(false)
                }
                prompt = refreshed
            }
        }
        let refreshOnAttempt = captured?.BuildTools != nil
        let connectionPolicy = ModelConnectionPolicy()
        let drainImmediate = SteeringDrain(work, identity.InteractionId, captured, conversation, writer)
        for {
            if setupToken.IsCancellationRequested { return CancelledRun(state) }
            let context = AttemptContext(work, number, state, phase, conversation, origin, flagSnapshot, captured, prompt, progress)
                with { ConnectionPolicy = connectionPolicy, FinalizeTools = finalizeTools, DrainImmediate = drainImmediate }
            var result RetryResult
            try {
                let pending = DriveTurnAsync(work, context, cancellation, writer,
                    if refreshOnAttempt { refresh } else { nil })
                result = await pending.ConfigureAwait(false)
            } catch (OperationCanceledException) when (cancellation.MainToken.IsCancellationRequested) {
                return CancelledRun(state)
            }
            if let failed = result as RetryResult.Failed {
                return FinishRunFailure(work, context, cancellation, writer, failed)
            }
            let succeeded = (result as RetryResult.Succeeded)!!
            let flags = AttemptResults.TurnFlags(succeeded.Outcome)
            if flags.ResponseEmitted || flags.UserHalted {
                return RunResult.Completed(flags, succeeded.Continuation,
                    terminalTool: (succeeded.Outcome as AttemptOutcome.ResponseEmitted)?.TerminalTool == true)
            }
            phase = if work.AgentId != nil { "subagent" } else if succeeded.Outcome is AttemptOutcome.SteeringInterrupted {
                "turnStart"
            } else { "toolFollowUp" }
            state = succeeded.Continuation.ForNextTurn(retryBudgetRemaining: true)
            if !refreshOnAttempt && refresh != nil &&
                (!(toolPhase != nil && invokeTool != nil) || succeeded.Outcome is not AttemptOutcome.ToolCallsReady) {
                try {
                    let refreshed = await refresh(cancellation.MainToken).ConfigureAwait(false)
                    prompt = refreshed
                } catch (OperationCanceledException) when (cancellation.MainToken.IsCancellationRequested) {
                    return CancelledRun(state)
                } catch (error McpDiscoveryChurnException) {
                    return FinishPreparationFailure(work with { Continuation = state },
                        cancellation.MainToken.IsCancellationRequested, error.Message)
                }
            }
            number++
        }
    }

    private func SteeringDrain(work TurnRunWork, interactionId string, captured PromptCapture?,
                               conversation SessionEventCore.RunConversation?, writer SessionEventCore.RunWriter)
                               Func[TurnAttemptContext, CancellationToken, Task]? {
        guard let lane = steering else { return nil }
        if conversation == nil || !string.IsNullOrEmpty(work.AgentId) { return nil }
        let frame = activeRun.Value!!
        let cwd = if captured != nil {
            EventEmissionFields.Text(ProjectionField.Member(captured.Document, "assembler"), "currentWorkingDirectory")
        } else { nil }
        return async (context, token) -> {
            if events.CurrentRunInteractionId == nil { return }
            let entries = await lane.TakeSteeringAsync(token).ConfigureAwait(false)
            for entry in entries {
                // Consumed entries are recorded even when the attempt is cancelled meanwhile.
                await preparation.EmitSteeringAsync(entry, interactionId, context.TurnId,
                    context.PreparedPrompt?.AgentMode ?? work.AgentMode, cwd, writer, CancellationToken.None).ConfigureAwait(false)
                frame.SetClientTurnId(entry.Options.Options.ClientTurnId)
            }
        }
    }

    private func AttemptContext(work TurnRunWork, number uint64, state ContinuationState, phase string,
                                conversation SessionEventCore.RunConversation?, origin ModelCallOrigin,
                                flagSnapshot FeatureFlagSnapshot?, captured PromptCapture?,
                                prompt PreparedPromptContext?, progress RunStreamProgress) TurnAttemptContext ->
        TurnAttemptContext(number.ToString(CultureInfo.InvariantCulture), work.Config, state, phase, conversation,
            CallId: Guid.NewGuid().ToString("N"), PreparedPrompt: prompt, BoundModel: captured?.Model,
            Reasoning: RequestReasoning(work.Effort),
            Origin: origin, FlagSnapshot: flagSnapshot, StreamProgress: progress, ReplayEnvironment: captured?.Replay,
            ToolVision: captured?.UserModel?.Vision == true, ToolsExecuteInPhase: toolPhase != nil && invokeTool != nil,
            ReplayDecision: activeRun.Value?.ReplayDecision)

    private func RequestReasoning(effort string?) ProviderReasoningOptions? {
        let requested = ReasoningPolicy.ParseEffort(effort)
        let summary ReasoningSummary? = switch readSummary?.Invoke() {
            case "none": ReasoningSummary.None
            case "concise": ReasoningSummary.Concise
            case "detailed": ReasoningSummary.Detailed
            default: nil
        }
        return if requested == nil && summary == nil { nil } else { ProviderReasoningOptions(requested, summary) }
    }

    private func ConfigureRun(work TurnRunWork) TurnRunWork {
        let batch = work.Input?.Item as FifoItem.Messages
        let message = work.Input?.Item as FifoItem.Message
        let options = work.Input?.TurnOptions
        let kind = work.Kind ?? RunKind.Message
        let continuation = work.ContinuationRun || batch?.IsContinuation == true ||
            work.Input?.Item is FifoItem.ResumePending || kind is (RunKind.ResumePending or RunKind.Continuation)
        let previous = if continuation || kind is (RunKind.Notification or RunKind.Recovery) {
            events.ReadPersistedConversation()
        } else { nil }
        let origin = work.OriginatingMessageId ?? previous?.LastOriginatingMessageId
        let inheritedMode = if continuation && previous != nil && origin != nil &&
            previous.RunAgentModes.TryGetValue(origin, out let mode) { mode } else { nil }
        return work with {
            Config = work.Config with {
                ResponseFormat = batch?.TurnResponseFormat ?? options?.ResponseFormat ?? work.Config.ResponseFormat,
                RequestHeaders = batch?.TurnRequestHeaders ?? options?.RequestHeaders ?? work.Config.RequestHeaders
            },
            InteractionId = (if kind == RunKind.Notification {
                work.InteractionId ?? previous?.LastUserInteractionId
            } else { nil }) ??
                Guid.NewGuid().ToString("D"),
            AgentMode = (batch?.TurnAgentMode ?? options?.AgentMode)?.ToString().ToLowerInvariant() ??
                work.AgentMode ?? inheritedMode ?? readMode?.Invoke(),
            Effort = (batch?.TurnReasoningEffort ?? options?.ReasoningEffort)?.ToString().ToLowerInvariant() ?? work.Effort,
            ContinuationRun = continuation,
            OriginatingMessageId = work.OriginatingMessageId ??
                (if continuation || kind == RunKind.Recovery { previous?.LastOriginatingMessageId } else { nil }) ??
                batch?.Primary?.MessageId ?? message?.MessageId ??
                (if string.IsNullOrEmpty(work.AgentId) { SessionId.Mint() } else { nil })
        }
    }

    private async func CapturePromptAsync(work TurnRunWork, flags FeatureFlagSnapshot?, previous PromptCapture?,
                                          token CancellationToken) Task[PromptCapture?] {
        if let capture = capturePromptAsync {
            return await capture(work, flags, previous, token).ConfigureAwait(false)
        }
        return promptInputs?.Invoke(work, flags, previous)
    }

    private async func RefreshPromptAsync(work TurnRunWork, flags FeatureFlagSnapshot?, previous PromptCapture,
                                          writer SessionEventCore.RunWriter, token CancellationToken) Task[PreparedPromptContext] {
        let capture = await CapturePromptAsync(work, flags, previous, token).ConfigureAwait(false)
        return writer.PreparePrompt(promptCache, capture!!)
    }

    private async func PrepareRunAsync(work TurnRunWork, identity UserMessageRunIdentity, flagSnapshot FeatureFlagSnapshot?,
                                      writer SessionEventCore.RunWriter, conversation SessionEventCore.RunConversation?,
                                      origin ModelCallOrigin, phase string, progress RunStreamProgress,
                                      token CancellationToken) Task[PreparedRun] {
        token.ThrowIfCancellationRequested()
        let captured = await CapturePromptAsync(work, flagSnapshot, nil, token).ConfigureAwait(false)
        token.ThrowIfCancellationRequested()
        if work.Input != nil && captured == nil { throw InvalidOperationException("Queued work requires prompt inputs.") }
        if let model = captured?.UserModel { conversation?.BindNativeDocuments(model) }
        let preview = if captured != nil { writer.PreparePrompt(promptCache, captured) } else { nil }
        token.ThrowIfCancellationRequested()
        if work.ContinuationRun && captured != nil && captured.UserModel?.Route.ClientKind == ClientKind.Anthropic &&
            work.Model is ProviderModelClient provider {
            let context = AttemptContext(work, work.Config.FirstTurn, work.Continuation, phase, conversation,
                origin, flagSnapshot, captured, preview, progress)
            if provider.EndsWithFinalReply(context) {
                return PreparedRun(nil, nil, Skip: true)
            }
        }
        let cwd = if captured != nil {
            EventEmissionFields.Text(ProjectionField.Member(captured.Document, "assembler"), "currentWorkingDirectory")
        } else { nil }
        let model = captured?.Model?.SelectionId ?? work.Config.Model
        await preparation.EmitUsersAsync(work, identity, cwd, model, captured?.UserModel, writer, token).ConfigureAwait(false)
        var prompt PreparedPromptContext? = nil
        if captured != nil {
            let publication = PromptPublication(promptCache, captured, identity.InteractionId)
            let recorded = await writer.EmitPromptAsync(publication, work.AgentId, token).ConfigureAwait(false)
            let prepared = publication.Prepared!!
            let published = EventEmissionFields.Text(recorded.Snapshot().Data, "content")!!
            prompt = if published == prepared.SystemMessage { prepared } else {
                prepared with { SystemMessage = published, Blocks = nil }
            }
        }
        await preparation.SessionStartAsync(identity).ConfigureAwait(false)
        preparation.Complete(cwd, model, work.AgentId == nil)
        return PreparedRun(captured, prompt)
    }

    private func FinishPreparationFailure(work TurnRunWork, cancelled bool, safeMessage string? = nil,
                                          failSendWait bool = false) RunResult {
        // Preparation errors may carry prompt or attachment contents. Publish only a fixed diagnostic.
        let diagnostic = safeMessage ?? "User-message preparation failed."
        let failure FailedRun = if cancelled {
            FailedRun.AbortedRun(AttemptOutcome.UserAbort(nil, InterfaceStrings.Format(StringKeys.S05_006), TurnCancellationSource.Main))
        } else { FailedRun.InternalRunError(AttemptOutcome.NonRetryableError("internal", diagnostic)) }
        let message = if let abort = failure.LastAttempt as AttemptOutcome.UserAbort { AbortMessage(abort) }
            else { diagnostic }
        let input = TerminalErrorPlanner.FromAttempt(failure.LastAttempt, message)
        let plan = TerminalErrorPlanner.Plan(input)
        let frame = activeRun.Value!!
        frame.FailSendWait = failSendWait
        if let builder = plan.Event(input, work.OriginatingMessageId) {
            frame.TerminalError = EventEmission(builder.EventType, builder.BuildRawData(), AgentId: work.AgentId)
        }
        return RunResult.Failed(failure, message, work.Continuation, plan.Outcome)
    }

    private func MissingRequiredTool(item FifoItem?, surface SessionToolSurface?) string? {
        if let single = item as FifoItem.Message {
            let name = EventEmissionFields.Text(single.ParamsJson, "requiredTool")
            if name != nil && !HasRequiredTool(surface, name) { return name }
        }
        if let batch = item as FifoItem.Messages {
            for entry in batch.Items {
                if let name = entry.Options.RequiredTool {
                    if !HasRequiredTool(surface, name) { return name }
                }
            }
        }
        return nil
    }

    private func HasRequiredTool(surface SessionToolSurface?, name string) bool {
        if surface != nil {
            for tool in surface.Tools {
                if tool.Name == name { return true }
            }
        }
        return false
    }

    private async func DriveTurnAsync(work TurnRunWork, context TurnAttemptContext,
                                     cancellation RunCancellation, writer SessionEventCore.RunWriter,
                                     refreshPrompt Func[CancellationToken, Task[PreparedPromptContext]]?) Task[RetryResult] {
        using let modelTurn = ModelTurnScope()
        let frame = activeRun.Value!!
        let start = AssistantTurnStartEventBuilder(context.TurnId).WithModel(work.Config.Model).WithInteractionId(work.InteractionId)
            .WithAgentMode(context.PreparedPrompt?.AgentMode ?? work.AgentMode).WithPhase(context.Phase).WithEffort(work.Effort)
        let _ = await writer.EmitTurnStartAsync(EventEmission(start.EventType, start.BuildRawData(), AgentId: work.AgentId),
            frame.TurnEnd, cancellation.MainToken).ConfigureAwait(false)
        frame.TurnEnd = nil
        try {
            let pending = RetryLoopAsync(work, context with { ModelTurn = modelTurn, UsageWriter = writer }, cancellation, writer,
                refreshPrompt)
            return await pending.ConfigureAwait(false)
        } finally {
            let end = AssistantTurnEndEventBuilder(context.TurnId).WithModel(work.Config.Model)
                .WithParentToolCallId(work.ParentToolCallId)
            frame.TurnEnd = EventEmission(end.EventType, end.BuildRawData(), AgentId: work.AgentId)
        }
    }

    private async func RetryLoopAsync(work TurnRunWork, context TurnAttemptContext,
                                     cancellation RunCancellation, writer SessionEventCore.RunWriter,
                                     refreshPrompt Func[CancellationToken, Task[PreparedPromptContext]]?) Task[RetryResult] {
        var current = context
        var budget = TurnRetryBudget()
        var waited = TimeSpan.Zero
        let turnStarted = clock.GetTimestamp()
        let repetition = TurnRepetition()
        var slowFailures = 0U
        var unfinalizable = false
        for {
            // Keep the run's model and flag bindings; capture tool edits before each request.
            if current.RepeatUpload == nil && refreshPrompt != nil {
                try {
                    let refreshed = await refreshPrompt(cancellation.MainToken).ConfigureAwait(false)
                    current = current with { PreparedPrompt = refreshed }
                } catch (OperationCanceledException) when (cancellation.MainToken.IsCancellationRequested) {
                    return FinishRetry(Abort(current).Outcome, current.Continuation, budget, waited)
                } catch (error McpDiscoveryChurnException) {
                    return FinishRetry(AttemptOutcome.NonRetryableError("internal", error.Message), current.Continuation, budget, waited)
                }
            }
            let retryAllowed = budget.TryRetry(current.Config, ResponseClassification.EmptyDelaySeconds, processorRecovery: false) != nil
            let allowCredentialRefresh = current.Continuation.RetryBudgetRemaining &&
                budget.TryRetry(current.Config, 0.0, processorRecovery: true) != nil
            let pending = AttemptAsync(work, current with { AllowCredentialRefresh = allowCredentialRefresh },
                cancellation, writer, retryAllowed, repetition)
            let attempt = await pending.ConfigureAwait(false)
            current = current with { Continuation = attempt.Result.Continuation }
            var outcome = ApplyAbort(current, cancellation, attempt.Result.Outcome)
            // Completion can fail or be cancelled after an otherwise successful call.
            if !attempt.Skipped && !attempt.FailureReported &&
                !(attempt.ProviderSucceeded && outcome is AttemptOutcome.UserAbort) {
                if let failure = FailureEvent(work, outcome, attempt) {
                    await writer.EmitAsync(failure).ConfigureAwait(false)
                    outcome = ApplyAbort(current, cancellation, outcome)
                }
            }
            let api = outcome as AttemptOutcome.ApiError
            // Only a complete frame boundary or a done marker permits retry after output.
            if attempt.OutputObserved && (outcome as AttemptOutcome.NonApiRetry)?.AllowsRetryAfterOutput != true {
                if let failed = outcome as AttemptOutcome.NonApiRetry {
                    outcome = AttemptOutcome.NonRetryableError(failed.ResultClass, failed.LastErrorMessage)
                }
                return FinishRetry(outcome, attempt.Result.Continuation, budget, waited)
            }
            if outcome is AttemptOutcome.NonApiRetry failed && failed.DoneUnfinalizable {
                if unfinalizable {
                    let terminal = AttemptOutcome.NonRetryableError(failed.ResultClass,
                        "The response stopped before completing. Try again or choose another model.")
                    return FinishRetry(terminal, attempt.Result.Continuation, budget, waited)
                }
                unfinalizable = true
            }
            if let limit = current.Config.MaxSlowStreamRetries {
                if outcome is AttemptOutcome.NonApiRetry slow &&
                    slow.Reason is ("streaming_error" or "connect-stage") && attempt.Elapsed >= TimeSpan.FromSeconds(300) {
                    slowFailures++
                    if slowFailures > limit {
                        let message = AttemptResults.SlowStreamMessage(slow, budget.Retries + 1U, clock.GetElapsedTime(turnStarted))
                        return Exhausted(slow, budget, waited, attempt.Result.Continuation, message)
                    }
                }
            }
            if PlanRetry(current, budget, outcome) is TurnRetryPlan plan {
                let next = if api != nil && !api.IsMessagesShapeRecovery {
                    budget.TryApiRetry(current.Config, plan.Delay.TotalSeconds, api)
                } else {
                    budget.TryRetry(current.Config, plan.Delay.TotalSeconds,
                        processorRecovery: api == nil && plan.Reason == "program_endpoint_unavailable")
                }
                if current.Continuation.RetryBudgetRemaining && next != nil && !cancellation.MainToken.IsCancellationRequested {
                    let recovery = outcome.UploadRecovery()
                    let upload = recovery?.Invoke()
                    if recovery != nil && upload == nil {
                        return FinishRetry(outcome, attempt.Result.Continuation, budget, waited)
                    }
                    let reduction = upload?.Reduction ?? api?.SizeRecovery
                    if plan.Delay > TimeSpan.Zero {
                        let retry = WaitForRetryAsync(cancellation, plan.Delay, work.AgentId == nil)
                        waited += await retry.ConfigureAwait(false)
                    }
                    if !cancellation.MainToken.IsCancellationRequested {
                        budget = next.Value
                        if let indices = api?.RejectedInlineIndices { current = current with { HoistedInlineIndices = indices } }
                        let reporting = EmitRetryAsync(work, current, writer, plan.Reason, reduction?.Notice)
                        await reporting.ConfigureAwait(false)
                        current = current with { UserInitiated = current.UserInitiated && !attempt.OutputObserved,
                            OmitHistoricalBinaries = current.OmitHistoricalBinaries || plan.ShrinkHistoricalBinaries,
                            ReportHistoricalBinaryRemoval = plan.ShrinkHistoricalBinaries,
                            SizeRecovery = reduction?.State ?? current.SizeRecovery,
                            ReportSizeBinaryRemoval = reduction?.RemovedBinaries ?? 0,
                            UploadStage = upload?.Stage ?? current.UploadStage, RepeatUpload = upload?.Repeat,
                            FreshConnection = api?.ResponseStatus == 421 || (current.FreshConnection && !attempt.ProviderDispatched) }
                        continue
                    }
                }
                if !cancellation.MainToken.IsCancellationRequested {
                    return Exhausted(outcome, budget, waited, attempt.Result.Continuation)
                }
                outcome = ApplyAbort(current, cancellation, outcome)
            }
            return FinishRetry(outcome, attempt.Result.Continuation, budget, waited)
        }
    }

    private func PlanRetry(context TurnAttemptContext, budget TurnRetryBudget, outcome AttemptOutcome) TurnRetryPlan? {
        if let api = outcome as AttemptOutcome.ApiError {
            return if api.RejectedInlineIndices == nil || context.AllowInlineSystem {
                ApiRetryPolicy.Plan(context.Config, budget, api, clock)
            } else { nil }
        }
        if let retry = outcome as AttemptOutcome.NonApiRetry {
            let connect = retry.Reason == "connect-stage"
            let seconds = if connect { Math.Min(Math.Pow(2, budget.Retries), 8.0) } else { retry.DelaySeconds }
            if seconds >= 0.0 && seconds <= context.Config.RateLimitRetryPolicy.MaxRetryAfterSeconds {
                return TurnRetryPlan(TimeSpan.FromSeconds(seconds), if connect { "streaming_error" } else { retry.Reason })
            }
        }
        return nil
    }

    private func ApplyAbort(context TurnAttemptContext, cancellation RunCancellation, outcome AttemptOutcome) AttemptOutcome ->
        if cancellation.MainToken.IsCancellationRequested && (outcome as AttemptOutcome.UserAbort)?.Source != TurnCancellationSource.Main {
            Abort(context).Outcome
        } else { outcome }

    private func FinishRetry(outcome AttemptOutcome, state ContinuationState,
                             budget TurnRetryBudget, waited TimeSpan) RetryResult ->
        switch outcome {
            case abort is AttemptOutcome.UserAbort: RetryResult.Failed(FailedRun.AbortedRun(abort, waited), AbortMessage(abort), state, waited)
            case api is AttemptOutcome.ApiError: RetryResult.Failed(FailedRun.RawApiFailure(api), api.Message, state, waited)
            case retry is AttemptOutcome.NonApiRetry: Exhausted(retry, budget, waited, state)
            case error is AttemptOutcome.NonRetryableError: RetryResult.Failed(
                FailedRun.InternalRunError(error), error.Message, state, waited)
            default: RetryResult.Succeeded(outcome, state)
        }

    private func Exhausted(outcome AttemptOutcome, budget TurnRetryBudget, waited TimeSpan,
                           state ContinuationState, messageOverride string? = nil) RetryResult.Failed {
        let failure = AttemptResults.Exhaust(outcome, budget.Retries, waited, messageOverride)
        return RetryResult.Failed(failure, AttemptResults.ExhaustionMessage(failure), state, waited)
    }

    private async func WaitForRetryAsync(cancellation RunCancellation, delay TimeSpan, root bool) Task[TimeSpan] {
        if let started = cancellation.TryStartBackoff(clock) {
            using let stage = if root { activity?.Enter(SessionMetadataActivityResultState.Retry) } else { nil }
            let token = cancellation.MainToken
            try {
                let sleep = RetryDelay.SleepAsync(delay, clock, token)
                await sleep.ConfigureAwait(false)
            } catch (OperationCanceledException) when (token.IsCancellationRequested) {}
            let resumedAt = clock.GetTimestamp()
            let endedAt = Math.Min(resumedAt, cancellation.CancelledAt ?? resumedAt)
            return clock.GetElapsedTime(started, endedAt)
        }
        return TimeSpan.Zero
    }

    private async func EmitRetryAsync(work TurnRunWork, context TurnAttemptContext, writer SessionEventCore.RunWriter,
                                     reason string, recoveryNotice string?) Task {
        let fields = Dictionary[string, JsonElement](StringComparer.Ordinal)
        fields.Add("turnId", EventEmissionFields.StringValue(context.TurnId))
        fields.Add("reason", EventEmissionFields.StringValue(reason))
        if let model = context.Config.Model { fields.Add("model", EventEmissionFields.StringValue(model)) }
        let emission = writer.EmitAsync(EventEmission("assistant.turn_retry", EventEmissionFields.Payload(fields), true, work.AgentId))
        await emission.ConfigureAwait(false)
        if work.AgentId != nil { return }
        if recoveryNotice != nil {
            let notice = SessionInfoEventBuilder(SessionInfoType(SessionInfoType.Notification), recoveryNotice)
            await writer.EmitAsync(EventEmission(notice.EventType, notice.BuildRawData(), true)).ConfigureAwait(false)
        }
        if reason is not ("rate_limit" or "request_too_large") {
            let message = switch reason {
                case "streaming_error": InterfaceStrings.Format(StringKeys.S05_008)
                case "api_error" or "transient_auth_error": InterfaceStrings.Format(StringKeys.S05_009)
                default: InterfaceStrings.Format(StringKeys.S05_011, []StringSlot{StringSlot("reason", reason)})
            }
            let notice = SessionInfoEventBuilder(SessionInfoType(SessionInfoType.ModelRetry), message)
            let reporting = writer.EmitAsync(EventEmission(notice.EventType, notice.BuildRawData(), true))
            await reporting.ConfigureAwait(false)
        }
    }

    private async func AttemptAsync(work TurnRunWork, context TurnAttemptContext,
                                    cancellation RunCancellation, writer SessionEventCore.RunWriter, retryAllowed bool,
                                    repetition TurnRepetition) Task[AttemptResult] {
        let streaming = if context.Config.Streaming {
            AttemptStreaming(writer, context.StreamProgress!!, work.AgentId, work.ParentToolCallId)
        } else { nil }
        let detector = if !repetition.Detected { StreamRepetition(repetition) } else { nil }
        let current = context with { Streaming = streaming }
        let attempt = await DispatchAsync(work, current, cancellation, writer, detector).ConfigureAwait(false)
        if attempt.Skipped { return attempt }
        let mainToken = cancellation.MainToken
        if (mainToken.IsCancellationRequested || attempt.Result.Outcome is (AttemptOutcome.UserAbort or AttemptOutcome.SteeringInterrupted)) &&
            detector?.ObserveCancellation() == true {
            await ReportRepetitionAsync(work, context, writer).ConfigureAwait(false)
        }
        let classified = if !mainToken.IsCancellationRequested && attempt.Result.Response != nil &&
            attempt.Result.Outcome is (AttemptOutcome.ResponseEmitted or AttemptOutcome.ToolCallsReady) {
            ResponseClassification.Classify(attempt.Result, current, retryAllowed, repetition.Detected)
        } else { ClassifiedResponse(attempt.Result, Persist: false) }
        let completion = classified.Result
        let outcome = if attempt.ProviderDispatched && completion.Outcome is not AttemptOutcome.SteeringInterrupted { completion.Outcome }
            else { ApplyAbort(context, cancellation, completion.Outcome) }
        // Publication can race with cancellation after decoding either success or failure.
        let failure = FailureEvent(work, attempt.CompletedApiFailure ?? completion.Outcome, attempt)
        if failure != nil { await writer.EmitAsync(failure).ConfigureAwait(false) }
        let committed = HashSet[string](StringComparer.Ordinal)
        if classified.Persist && !mainToken.IsCancellationRequested && completion.Response is ModelCompletionResult response {
            try {
                let pending = PersistCompletionAsync(response, current, work, writer, committed, mainToken)
                await pending.ConfigureAwait(false)
                if current.DrainImmediate != nil {
                    let _ = await steering!!.ClearInFlightSteeringAsync(CancellationToken.None).ConfigureAwait(false)
                }
                if let nudge = classified.Nudge {
                    await writer.EmitCompletionAsync(nudge with { AgentId = work.AgentId }, mainToken).ConfigureAwait(false)
                }
            } catch (OperationCanceledException) when (mainToken.IsCancellationRequested) {
                // The handoff below observes the same cancellation.
            }
        }
        if work.FinishAttempt != nil { BeforeFinishAttemptForTest?.Invoke(completion.Outcome) }
        let started = await CompleteToolsAsync(completion, current, work, writer, committed, mainToken).ConfigureAwait(false)
        let interrupted = completion.Outcome is AttemptOutcome.SteeringInterrupted
        let cancelled = cancellation.MainToken.IsCancellationRequested
        let handoff = if cancelled &&
            (attempt.Result.Response != nil || attempt.Result.Outcome is AttemptOutcome.ToolCallsReady || interrupted) {
            completion with { Outcome = ApplyAbort(context, cancellation, outcome), Response = nil }
        } else if !Object.ReferenceEquals(outcome, completion.Outcome) {
            completion with { Outcome = outcome }
        } else { started }
        let result = if let finish = work.FinishAttempt {
            await finish(context, handoff).ConfigureAwait(false)
        } else { handoff }
        return attempt with { Result = result, FailureReported = failure != nil,
            ProviderSucceeded = completion.Outcome is (AttemptOutcome.ResponseEmitted or AttemptOutcome.ToolCallsReady or AttemptOutcome.ContinuationAdded) }
    }

    private async func CompleteToolsAsync(result ModelAttemptResult, context TurnAttemptContext, work TurnRunWork,
                                          writer SessionEventCore.RunWriter, committed IReadOnlySet[string],
                                          token CancellationToken) Task[ModelAttemptResult] {
        if context.ToolsExecuteInPhase {
            if committed.Count == 0 { return result }
            // The phase drains already answered calls before observing cancellation.
            return await RunToolPhaseAsync(result, context, writer, committed, token).ConfigureAwait(false)
        }
        if committed.Count != 0 && result.Response is ModelCompletionResult response {
            let calls = TurnToolFeedback.Calls(response, committed)
            for call in calls.Where(call -> call.PrecomputedFailure != nil)
                .OrderBy(call -> call.PrecomputedOrder ?? int32.MaxValue) {
                // Keep the legacy wire shape for unbound failures on non-aborted runs.
                let unbound = call.PrecomputedOrder is int32 order && response.ToolFailures[order].PairedCall == nil
                let occurrence = if unbound && !token.IsCancellationRequested { nil } else { call.Occurrence }
                let receipt = ToolFailureReceipt(response, context, work, call.Id, call.PrecomputedFailure!!,
                    call.Caller, occurrence)
                let _ = await writer.EmitAsync(receipt).ConfigureAwait(false)
            }
        }
        return await StartExternalCallsAsync(result, context, work, writer, token).ConfigureAwait(false)
    }

    private async func RunToolPhaseAsync(result ModelAttemptResult, context TurnAttemptContext,
                                        writer SessionEventCore.RunWriter, committed IReadOnlySet[string],
                                        token CancellationToken) Task[ModelAttemptResult] {
        try {
            return await ExecuteToolPhaseAsync(result, context, writer, committed, token).ConfigureAwait(false)
        } catch (error Exception) {
            if error is OperationCanceledException && token.IsCancellationRequested { return result }
            return result with { Outcome = AttemptOutcome.NonRetryableError("internal",
                (error as McpDiscoveryChurnException)?.Message ?? "Tool phase failed.") }
        }
    }

    private async func ExecuteToolPhaseAsync(result ModelAttemptResult, context TurnAttemptContext,
                                            writer SessionEventCore.RunWriter, committed IReadOnlySet[string],
                                            token CancellationToken) Task[ModelAttemptResult] {
        guard let ready = result.Outcome as AttemptOutcome.ToolCallsReady else { return result }
        guard let response = result.Response else { return result }
        using let stage = if context.Origin?.AgentId == nil { activity?.Enter(SessionMetadataActivityResultState.Tool) } else { nil }
        let batch = TurnToolFeedback.Build(context, response, committed,
            (call, cancel) -> invokeTool!!(context, call, writer, cancel),
            async (_, receipt) -> {
                let emission = EventEmission("tool.execution_complete", receipt, AgentId: context.Origin?.AgentId)
                let _ = await writer.EmitAsync(emission).ConfigureAwait(false)
            }) with { Interrupted = (calls, elapsed) -> TurnToolFeedback.RecordInterruptionAsync(calls, elapsed, context, writer) }
        let output = largeOutput?.Invoke(context)
        let execution = toolPhase!!.RunAsync(if output == nil { batch } else { batch with { Output = output } }, token)
        let outcome = await execution.ConfigureAwait(false)
        token.ThrowIfCancellationRequested()
        context.Conversation?.RewriteToolCalls(ready.AssistantMessageStart, batch.Calls, outcome.EffectiveToolCalls)
        if let refresh = context.FinalizeTools {
            let pending = refresh(context, token)
            await pending.ConfigureAwait(false)
        }
        let injections = TurnToolFeedback.RecordInjectionsAsync(outcome, context, writer, token)
        await injections.ConfigureAwait(false)
        if outcome.UserHalted { return result with { Outcome = AttemptOutcome.RequestBlocked(ready.ResultClass) } }
        if outcome.ResponseEmitted { return result with { Outcome = AttemptOutcome.ResponseEmitted(ready.ResultClass, true) } }
        return result
    }

    private async func StartExternalCallsAsync(result ModelAttemptResult, context TurnAttemptContext, work TurnRunWork,
                                              writer SessionEventCore.RunWriter, token CancellationToken) Task[ModelAttemptResult] {
        if token.IsCancellationRequested { return result }
        guard let dispatch = prepareDispatch else { return result }
        guard let previous = result.Response else { return result }
        var started = result
        try {
            started = await dispatch(context, result, writer, work.AgentId, token).ConfigureAwait(false)
            if Object.ReferenceEquals(started, result) { return result }
            if let response = started.Response {
                await PersistToolFailuresAsync(response, previous.ToolFailures.Count, context, work, writer, token)
                    .ConfigureAwait(false)
            }
        } catch (OperationCanceledException) when (token.IsCancellationRequested) {
            // The handoff observes the same cancellation.
        }
        return started
    }

    private async func PersistCompletionAsync(response ModelCompletionResult, context TurnAttemptContext,
                                              work TurnRunWork, writer SessionEventCore.RunWriter, committed HashSet[string],
                                              token CancellationToken) Task {
        var index = 0
        for assistant in writer.PrepareAssistantChunks(response.AssistantEvents) {
            let pending = writer.EmitAssistantWithStartsAsync(AttributeAssistant(assistant, work),
                data -> ToolStarts(data, response.Completion.Model, context, work), token)
            let recorded = await pending.ConfigureAwait(false)
            // The starts commit with the assistant, before cancellable reasoning publication.
            if recorded && EventEmissionFields.Text(assistant.Data, "messageId") is string messageId {
                let requests = ProjectionField.Items(assistant.Data, "toolRequests")
                for position in 0 ... requests.Count {
                    if !string.IsNullOrEmpty(ProjectionField.Text(requests[position], "toolCallId")) {
                        let _ = committed.Add(ToolCompletionMatching.Occurrence(messageId, position))
                    }
                }
            }
            if let reasoning = EventEmissionFields.Text(assistant.Data, "reasoningText") {
                if reasoning != "" {
                    let emission = AttemptStreaming.ReasoningEvent(assistant.Data, reasoning, context.Streaming?.ReasoningId(index))
                    await writer.EmitCompletionAsync(emission with { AgentId = work.AgentId }, token).ConfigureAwait(false)
                }
            }
            index++
        }
    }

    private func ToolStarts(assistant JsonElement, model string?, context TurnAttemptContext,
                            work TurnRunWork) IReadOnlyList[EventEmission] {
        let events = List[EventEmission]()
        for request in ProjectionField.Items(assistant, "toolRequests") {
            let id = ProjectionField.Text(request, "toolCallId")
            if string.IsNullOrEmpty(id) { continue }
            let name = ProjectionField.Text(request, "name") ?? ""
            var descriptor SessionTool? = nil
            if let offered = context.PreparedPrompt?.Surface {
                for tool in offered.Tools {
                    if tool.Name == name {
                        descriptor = tool
                        break
                    }
                }
            }
            let metadata = descriptor?.Definition ?? default(JsonElement)
            let arguments = ProjectionField.Member(request, "arguments")
            let intention = if descriptor?.Source == SessionToolSource.Builtin { ShellTools.Intention(name, arguments) } else { nil }
            let start = ToolExecutionStartEventBuilder(id, name)
                .WithTurnId(context.TurnId).WithModel(model)
                .WithToolTitle(ProjectionField.Text(request, "toolTitle") ?? intention ?? ProjectionField.Text(metadata, "title"))
                .WithReadOnly(ProjectionField.Flag(metadata, "readOnly") ??
                    ProjectionField.Flag(ProjectionField.Member(metadata, "annotations"), "readOnlyHint"))
                .WithMcpServerName(ProjectionField.Text(request, "mcpServerName") ?? descriptor?.Server)
                .WithMcpServerDisplayName(ProjectionField.Text(request, "mcpServerDisplayName") ?? descriptor?.ServerDisplayName)
                .WithMcpToolName(ProjectionField.Text(request, "mcpToolName") ?? descriptor?.ServerTool)
                .WithMcpTransport(ProjectionField.Text(metadata, "mcpTransport"))
                .WithMcpConfigSource(ProjectionField.Text(metadata, "mcpConfigSource"))
                .WithDisplayVerbatim(ProjectionField.Flag(ProjectionField.Member(metadata, "_meta"), "com.github/displayVerbatim"))
            if arguments.ValueKind != JsonValueKind.Undefined { start.WithArguments(arguments) }
            if name is ("bash" or "powershell" or "write_bash" or "write_powershell") {
                if let hints = work.ShellStartHints?.Invoke(context, request) { start.WithShellToolInfo(hints) }
            }
            let description = ProjectionField.Member(metadata, "toolDescription")
            if description.ValueKind == JsonValueKind.Object { start.WithToolDescription(description) }
            events.Add(EventEmission(start.EventType, start.BuildRawData(), AgentId: work.AgentId))
        }
        return events
    }

    private func AttributeAssistant(assistant EventEmission, work TurnRunWork) EventEmission {
        let emission = assistant with { AgentId = work.AgentId }
        guard let origin = work.OriginatingMessageId else { return emission }
        if work.AgentId != nil { return emission }
        let fields = Dictionary[string, JsonElement](StringComparer.Ordinal)
        for property in emission.Data.EnumerateObject() { fields[property.Name] = property.Value }
        fields["originatingMessageId"] = EventEmissionFields.StringValue(origin)
        return emission with { Data = EventEmissionFields.Payload(fields) }
    }

    private async func PersistToolFailuresAsync(response ModelCompletionResult, first int32, context TurnAttemptContext,
                                                work TurnRunWork, writer SessionEventCore.RunWriter, token CancellationToken) Task {
        var occurrences Dictionary[ToolCall, string]? = nil
        for index in first ... response.ToolFailures.Count {
            let failure = response.ToolFailures[index]
            var occurrence string? = nil
            if let paired = failure.PairedCall {
                let ids = occurrences ?? response.CallOccurrences()
                occurrences = ids
                occurrence = ids.GetValueOrDefault(paired)
            }
            let receipt = ToolFailureReceipt(response, context, work, failure.ToolCallId!!,
                (failure.Content as TextContent)!!.Value, (failure.PairedCall?.Caller ?? failure.Caller)?.CallerId, occurrence)
            await writer.EmitCompletionAsync(receipt, token).ConfigureAwait(false)
        }
    }

    private func ToolFailureReceipt(response ModelCompletionResult, context TurnAttemptContext, work TurnRunWork,
                                    id string, message string, caller string?, occurrence string?) EventEmission {
        let error = ToolExecutionErrorBuilder(message).WithCode("failure")
        let result = ToolExecutionCompleteEventBuilder(id, false).WithError(error).WithModel(response.Completion.Model)
            .WithInteractionId(work.InteractionId).WithTurnId(context.TurnId)
        if caller != nil { result.WithResponsesCaller(ToolExecutionCompleteDataResponsesCallerBuilder("program", caller)) }
        if occurrence != nil { result.WithToolCallOccurrence(occurrence) }
        return EventEmission(result.EventType, result.BuildRawData(), AgentId: work.AgentId)
    }

    private async func DispatchAsync(work TurnRunWork, context TurnAttemptContext,
                                     cancellation RunCancellation, writer SessionEventCore.RunWriter,
                                     detector StreamRepetition?) Task[AttemptResult] {
        using let attempt = cancellation.BeginAttempt()
        if cancellation.MainToken.IsCancellationRequested { return AttemptResult(Abort(context), Skipped: true) }
        using let stage = if work.AgentId == nil { activity?.Enter(SessionMetadataActivityResultState.Model) } else { nil }
        let started = clock.GetTimestamp()
        let dispatch = ModelDispatchState(cancellation.MainToken, attempt.InterruptToken)
        try {
            let pending = work.Model.AttemptAsync(context with { DispatchState = dispatch },
                chunk -> ForwardChunkAsync(context, work, chunk, writer, detector), attempt.HttpToken)
            let result = await pending.ConfigureAwait(false)
            return AttemptResult(result, Elapsed: clock.GetElapsedTime(started), ProviderDispatched: dispatch.Written.IsDispatched,
                OutputObserved: dispatch.OutputObserved, ResponseOrigin: dispatch.ResponseOrigin,
                ProviderAttemptStarted: !dispatch.PreparingToDispatch)
        } catch (OperationCanceledException) {
            let source = dispatch.Source
            if source == TurnCancellationSource.None && !attempt.HttpToken.IsCancellationRequested { rethrow }
            let origin = if source == TurnCancellationSource.None { attempt.FiredSource } else { source }
            let result = if origin == TurnCancellationSource.Main {
                Abort(context)
            } else { ModelAttemptResult(AttemptOutcome.SteeringInterrupted(nil, nil), context.Continuation) }
            return AttemptResult(result, Skipped: dispatch.PreparingToDispatch, Elapsed: clock.GetElapsedTime(started),
                ProviderDispatched: dispatch.Written.IsDispatched, OutputObserved: dispatch.OutputObserved,
                ResponseOrigin: dispatch.ResponseOrigin, CompletedApiFailure: dispatch.CompletedApiFailure,
                ProviderAttemptStarted: !dispatch.PreparingToDispatch)
        }
    }

    private func Abort(context TurnAttemptContext) ModelAttemptResult ->
        ModelAttemptResult(AttemptOutcome.UserAbort(nil, InterfaceStrings.Format(StringKeys.S05_006),
            TurnCancellationSource.Main), context.Continuation)

    private func AbortMessage(abort AttemptOutcome.UserAbort) string ->
        if abort.Source == TurnCancellationSource.Main || abort.ErrorText == nil {
            InterfaceStrings.Format(StringKeys.S05_006, 1)
        } else { abort.ErrorText }

    private async func ForwardChunkAsync(context TurnAttemptContext, work TurnRunWork, chunk StreamingChunk,
                                        writer SessionEventCore.RunWriter, detector StreamRepetition?) ValueTask {
        if let stream = context.Streaming { await stream.PublishAsync(chunk).ConfigureAwait(false) }
        if detector != nil && ((chunk.Content != nil && detector.Observe(chunk.Content, StreamOutput.Answer)) ||
            (chunk.ReasoningContent != nil && detector.Observe(chunk.ReasoningContent, StreamOutput.Reasoning))) {
            await ReportRepetitionAsync(work, context, writer).ConfigureAwait(false)
        }
        if let forward = work.OnChunk { await forward(chunk).ConfigureAwait(false) }
    }

    private func ReportRepetitionAsync(work TurnRunWork, context TurnAttemptContext,
                                       writer SessionEventCore.RunWriter) Task[RecordedSessionEvent?] {
        let fields = Dictionary[string, JsonElement]{["turnId"] = EventEmissionFields.StringValue(context.TurnId)}
        return writer.EmitAsync(EventEmission("conversation.repetition.detected", EventEmissionFields.Payload(fields), true, work.AgentId))
    }

    private func EmitAsync(writer SessionEventCore.RunWriter, builder SessionEventBuilder, agentId string?) Task[RecordedSessionEvent?] ->
        writer.EmitAsync(EventEmission(builder.EventType, builder.BuildRawData(), AgentId: agentId))

    private func FinishRunFailure(work TurnRunWork, context TurnAttemptContext, cancellation RunCancellation,
                                  writer SessionEventCore.RunWriter, failed RetryResult.Failed) RunResult {
        let attempt = ApplyAbort(context, cancellation, failed.Failure.LastAttempt)
        let abort = attempt as AttemptOutcome.UserAbort
        if abort != nil && failed.Failure is not FailedRun.AbortedRun { writer.ReportSuppressedRunFailure() }
        let message = if abort == nil { failed.Message } else { AbortMessage(abort) }
        let input = TerminalErrorPlanner.FromAttempt(attempt, message)
        let plan = TerminalErrorPlanner.Plan(input)
        if let builder = plan.Event(input, work.OriginatingMessageId) {
            activeRun.Value!!.TerminalError = EventEmission(builder.EventType, builder.BuildRawData(), AgentId: work.AgentId)
        }
        return RunResult.Failed(if abort == nil || failed.Failure is FailedRun.AbortedRun { failed.Failure }
            else { FailedRun.AbortedRun(abort, failed.TotalWait) },
            message, failed.Continuation, plan.Outcome)
    }

    private func FailureEvent(work TurnRunWork, outcome AttemptOutcome, attempt AttemptResult) EventEmission? {
        if outcome.ResultClass == "offline" || outcome.ResultClass == ModelReplayFailure.ResultClass { return nil }
        if outcome.ResultClass == ResponseClassification.ExhaustedReasoning { return nil }
        if !attempt.ProviderAttemptStarted && attempt.ResponseOrigin == nil { return nil }
        if outcome is AttemptOutcome.UserAbort && !attempt.ProviderDispatched && attempt.ResponseOrigin == nil { return nil }
        let (message, kind) = switch outcome {
            case api is AttemptOutcome.ApiError: (api.Message, "api")
            case retry is AttemptOutcome.NonApiRetry: (retry.LastErrorMessage, "transport")
            case abort is AttemptOutcome.UserAbort: (AbortMessage(abort), "transport")
            case error is AttemptOutcome.NonRetryableError: (error.Message, "transport")
            default: (nil, nil)
        }
        if message == nil { return nil }
        let fields = Dictionary[string, JsonElement](StringComparer.Ordinal)
        fields.Add("source", EventEmissionFields.StringValue(if work.AgentId == nil { "top_level" } else { "subagent" }))
        if let origin = attempt.ResponseOrigin { fields.Add("responseOrigin", EventEmissionFields.StringValue(origin)) }
        fields.Add("errorMessage", EventEmissionFields.StringValue(message))
        if let model = work.Config.Model { fields.Add("model", EventEmissionFields.StringValue(model)) }
        if kind != nil { fields.Add("failureKind", EventEmissionFields.StringValue(kind)) }
        if let failure = (outcome as AttemptOutcome.ApiError)?.ProviderFailure {
            fields.Add("errorCode", EventEmissionFields.StringValue(failure.DiagnosticCode))
            fields.Add("errorType", EventEmissionFields.StringValue(failure.Class))
            if let status = failure.Status { fields.Add("statusCode", JsonElement.Parse(status.ToString(CultureInfo.InvariantCulture))) }
        }
        return EventEmission("model.call_failure", EventEmissionFields.Payload(fields), true, work.AgentId)
    }

    private data class AttemptResult(Result ModelAttemptResult,
                                     Skipped bool = false, Elapsed TimeSpan = default(TimeSpan), FailureReported bool = false,
                                     ProviderDispatched bool = false, OutputObserved bool = false, ResponseOrigin string? = nil,
                                     CompletedApiFailure AttemptOutcome.ApiError? = nil, ProviderSucceeded bool = false,
                                     ProviderAttemptStarted bool = false)

    private abstract class RetryResult(continuation ContinuationState) {
        internal let Continuation ContinuationState = continuation
        internal sealed class Succeeded(outcome AttemptOutcome, continuation ContinuationState) : RetryResult(continuation) {
            internal let Outcome AttemptOutcome = outcome
        }
        internal sealed class Failed(failure FailedRun, message string, continuation ContinuationState, totalWait TimeSpan)
            : RetryResult(continuation) {
            internal let Failure FailedRun = failure
            internal let Message string = message
            internal let TotalWait TimeSpan = totalWait
        }
    }
}
