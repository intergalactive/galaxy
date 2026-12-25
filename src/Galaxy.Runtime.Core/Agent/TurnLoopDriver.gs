package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal data class TurnRunWork(Config TurnLoopConfig, Model IModelClient, Continuation ContinuationState,
                                OnChunk Func[StreamingChunk, ValueTask]? = nil,
                                FinishAttempt Func[TurnAttemptContext, ModelAttemptResult, Task[ModelAttemptResult]]? = nil,
                                Settle Func[RunResult, Task]? = nil,
                                InteractionId string? = nil, AgentMode string? = nil, Effort string? = nil,
                                AgentId string? = nil, ParentToolCallId string? = nil, ContinuationRun bool = false)

internal abstract class RunResult(continuation ContinuationState) {
    internal let Continuation ContinuationState = continuation
    internal sealed class Completed(flags TurnResultFlags, continuation ContinuationState) : RunResult(continuation) {
        internal let Flags TurnResultFlags = flags
    }
    internal sealed class Failed(failure FailedRun, message string, continuation ContinuationState) : RunResult(continuation) {
        internal let Failure FailedRun = failure
        internal let Message string = message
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

internal sealed class TurnLoopDriver(events SessionEventCore, cancellation SessionTurnCancellation) {
    private data class QueuedRun(Result RunResult, MainCancelled bool)

    private sealed class RunFrame(context AsyncLocal[RunFrame?], parent RunFrame?) : IDisposable {
        private var active int32 = 1
        internal prop Parent RunFrame? -> parent
        internal prop IsActive bool -> Volatile.Read(in active) != 0

        public func Dispose() {
            Volatile.Write(ref active, 0)
            context.Value = parent
        }
    }

    private let activeRun AsyncLocal[RunFrame?] = AsyncLocal[RunFrame?]()
    private let queue Channel[TurnRunWork] = Channel.CreateUnbounded[TurnRunWork](UnboundedChannelOptions{
        SingleReader: true, AllowSynchronousContinuations: false
    })
    private var draining int32
    internal var BeforeFinishAttemptForTest Action[AttemptOutcome]? = nil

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
                let result = completed.Result
                results.Add(result)
                if completed.MainCancelled { return QueueDrainResult.Aborted(results.ToImmutable()) }
                if let failed = result as RunResult.Failed {
                    if failed.Failure is FailedRun.AbortedRun { return QueueDrainResult.Aborted(results.ToImmutable()) }
                }
            }
            return QueueDrainResult.Drained(results.ToImmutable())
        } finally {
            Volatile.Write(ref draining, 0)
        }
    }

    private async func RunQueuedAsync(work TurnRunWork) Task[QueuedRun?] {
        using let writer = events.AdmitRun()
        if writer == nil { return nil }
        using let run = cancellation.TryBeginRun()
        if run == nil { return nil }
        let result = await RunAdmittedAsync(work, run, writer).ConfigureAwait(false)
        return QueuedRun(result, cancellation.FinishQueuedRun(run))
    }

    internal async func RunAsync(work TurnRunWork, cancellation RunCancellation) Task[RunResult] {
        using let writer = events.AdmitRun() ?? throw ObjectDisposedException(nameof(SessionEventCore))
        return await RunAdmittedAsync(work, cancellation, writer).ConfigureAwait(false)
    }

    private async func RunAdmittedAsync(work TurnRunWork, cancellation RunCancellation,
                                       writer SessionEventCore.RunWriter) Task[RunResult] {
        using let frame = RunFrame(activeRun, activeRun.Value)
        activeRun.Value = frame
        using let conversation = if string.IsNullOrEmpty(work.AgentId) { writer.BeginConversation() } else { nil }
        let result = await TurnLoopAsync(work, cancellation, writer, conversation).ConfigureAwait(false)
        if let settle = work.Settle { await settle(result).ConfigureAwait(false) }
        return result
    }

    private async func TurnLoopAsync(work TurnRunWork, cancellation RunCancellation,
                                    writer SessionEventCore.RunWriter,
                                    conversation SessionEventCore.RunConversation?) Task[RunResult] {
        var number = work.Config.FirstTurn
        var state = work.Continuation
        var phase = if work.AgentId != nil { "subagent" } else if work.ContinuationRun { "continuation" } else { "turnStart" }
        for {
            let id = number.ToString(CultureInfo.InvariantCulture)
            let context = TurnAttemptContext(id, work.Config, state, phase, conversation)
            let pending = DriveTurnAsync(work, context, cancellation, writer)
            let result = await pending.ConfigureAwait(false)
            if let failed = result as RetryResult.Failed {
                return RunResult.Failed(failed.Failure, failed.Message, failed.Continuation)
            }
            let succeeded = (result as RetryResult.Succeeded)!!
            let flags = AttemptResults.TurnFlags(succeeded.Outcome)
            if flags.ResponseEmitted || flags.UserHalted {
                return RunResult.Completed(flags, succeeded.Continuation)
            }
            phase = if work.AgentId != nil { "subagent" } else if succeeded.Outcome is AttemptOutcome.SteeringInterrupted {
                "turnStart"
            } else { "toolFollowUp" }
            state = succeeded.Continuation.ForNextTurn(work.Config.MaxRetries > 0U)
            number++
        }
    }

    private async func DriveTurnAsync(work TurnRunWork, context TurnAttemptContext,
                                     cancellation RunCancellation, writer SessionEventCore.RunWriter) Task[RetryResult] {
        let start = AssistantTurnStartEventBuilder(context.TurnId).WithModel(work.Config.Model).WithInteractionId(work.InteractionId)
            .WithAgentMode(work.AgentMode).WithPhase(context.Phase).WithEffort(work.Effort)
        await EmitAsync(writer, start, work.AgentId).ConfigureAwait(false)
        try {
            let pending = RetryLoopAsync(work, context, cancellation)
            let result = await pending.ConfigureAwait(false)
            if let failed = result as RetryResult.Failed {
                if failed.ProviderDispatched || !(failed.Failure is FailedRun.AbortedRun) {
                    let reporting = EmitFailureAsync(writer, work, failed)
                    await reporting.ConfigureAwait(false)
                }
            }
            return result
        } finally {
            let end = AssistantTurnEndEventBuilder(context.TurnId).WithModel(work.Config.Model)
                .WithParentToolCallId(work.ParentToolCallId)
            await EmitAsync(writer, end, work.AgentId).ConfigureAwait(false)
        }
    }

    private async func RetryLoopAsync(work TurnRunWork, context TurnAttemptContext,
                                     cancellation RunCancellation) Task[RetryResult] {
        let attempt = await AttemptAsync(work, context, cancellation).ConfigureAwait(false)
        let state = attempt.Result.Continuation
        let observed = attempt.Result.Outcome
        let outcome = if cancellation.MainToken.IsCancellationRequested && !(observed is AttemptOutcome.UserAbort) {
            Abort(context).Outcome
        } else { observed }
        return switch outcome {
            case abort is AttemptOutcome.UserAbort: RetryResult.Failed(FailedRun.AbortedRun(abort),
                if abort.Source == TurnCancellationSource.Main || abort.ErrorText == nil {
                    InterfaceStrings.Format(StringKeys.S05_006, 1)
                } else { abort.ErrorText }, state, attempt.ProviderDispatched,
                attempt.TransportSource == TurnCancellationSource.Main)
            case api is AttemptOutcome.ApiError: RetryResult.Failed(
                FailedRun.RawApiFailure(api), api.Message, state, attempt.ProviderDispatched)
            case retry is AttemptOutcome.NonApiRetry: RetryResult.Failed(
                AttemptResults.Exhaust(retry, 0U, TimeSpan.Zero), retry.LastErrorMessage, state, attempt.ProviderDispatched)
            case error is AttemptOutcome.NonRetryableError: RetryResult.Failed(
                FailedRun.InternalRunError(error), error.Message, state, attempt.ProviderDispatched)
            default: RetryResult.Succeeded(outcome, state)
        }
    }

    private async func AttemptAsync(work TurnRunWork, context TurnAttemptContext,
                                    cancellation RunCancellation) Task[AttemptResult] {
        let attempt = await DispatchAsync(work, context, cancellation).ConfigureAwait(false)
        if !attempt.Started { return attempt }
        if let finish = work.FinishAttempt {
            BeforeFinishAttemptForTest?.Invoke(attempt.Result.Outcome)
            let handoff = if attempt.Result.Outcome is AttemptOutcome.SteeringInterrupted &&
                cancellation.MainToken.IsCancellationRequested {
                let source = if attempt.TransportSource == TurnCancellationSource.Interrupt { TurnCancellationSource.Main }
                    else { attempt.TransportSource }
                let result = attempt.Result with { Outcome = Abort(context).Outcome }
                attempt with { Result = result, TransportSource = source }
            } else { attempt }
            let result = await finish(context, handoff.Result).ConfigureAwait(false)
            return handoff with { Result = result }
        }
        return attempt
    }

    private async func DispatchAsync(work TurnRunWork, context TurnAttemptContext,
                                     cancellation RunCancellation) Task[AttemptResult] {
        using let attempt = cancellation.BeginAttempt()
        if cancellation.MainToken.IsCancellationRequested {
            return AttemptResult(Abort(context), Started: false, ProviderDispatched: false)
        }
        let dispatch = RequestWriteMarker()
        try {
            let pending = work.Model.AttemptAsync(context, work.OnChunk ?? IgnoreChunk, attempt.HttpToken, dispatch)
            let result = await pending.ConfigureAwait(false)
            return AttemptResult(result, Started: true, ProviderDispatched: dispatch.IsDispatched)
        } catch (OperationCanceledException) {
            if !attempt.HttpToken.IsCancellationRequested { rethrow }
            let origin = if cancellation.MainToken.IsCancellationRequested { TurnCancellationSource.Main } else { attempt.FiredSource }
            let result = if origin == TurnCancellationSource.Main {
                Abort(context)
            } else { ModelAttemptResult(AttemptOutcome.SteeringInterrupted(nil, nil), context.Continuation) }
            return AttemptResult(result, Started: true, ProviderDispatched: dispatch.IsDispatched, TransportSource: origin)
        }
    }

    private func Abort(context TurnAttemptContext) ModelAttemptResult ->
        ModelAttemptResult(AttemptOutcome.UserAbort(nil, InterfaceStrings.Format(StringKeys.S05_006),
            TurnCancellationSource.Main), context.Continuation)

    private func IgnoreChunk(_ StreamingChunk) ValueTask -> ValueTask.CompletedTask

    private func EmitAsync(writer SessionEventCore.RunWriter, builder SessionEventBuilder, agentId string?) Task[RecordedSessionEvent] ->
        writer.EmitAsync(EventEmission(builder.EventType, builder.BuildRawData(), AgentId: agentId))

    private func EmitFailureAsync(writer SessionEventCore.RunWriter, work TurnRunWork,
                                  failed RetryResult.Failed) Task[RecordedSessionEvent] {
        let fields = Dictionary[string, JsonElement](StringComparer.Ordinal)
        fields.Add("source", EventEmissionFields.StringValue(if work.AgentId == nil { "top_level" } else { "subagent" }))
        fields.Add("errorMessage", EventEmissionFields.StringValue(failed.Message))
        if let model = work.Config.Model { fields.Add("model", EventEmissionFields.StringValue(model)) }
        if failed.Failure is FailedRun.RawApiFailure {
            fields.Add("failureKind", EventEmissionFields.StringValue("api"))
        } else if failed.TransportCancelled && failed.Failure is FailedRun.AbortedRun {
            fields.Add("failureKind", EventEmissionFields.StringValue("transport"))
        }
        return writer.EmitAsync(EventEmission("model.call_failure", EventEmissionFields.Payload(fields), true, work.AgentId))
    }

    private data class AttemptResult(Result ModelAttemptResult, Started bool, ProviderDispatched bool,
                                     TransportSource TurnCancellationSource = TurnCancellationSource.None)

    private abstract class RetryResult(continuation ContinuationState) {
        internal let Continuation ContinuationState = continuation
        internal sealed class Succeeded(outcome AttemptOutcome, continuation ContinuationState) : RetryResult(continuation) {
            internal let Outcome AttemptOutcome = outcome
        }
        internal sealed class Failed(failure FailedRun, message string, continuation ContinuationState,
                                     providerDispatched bool, transportCancelled bool = false) : RetryResult(continuation) {
            internal let Failure FailedRun = failure
            internal let Message string = message
            internal let ProviderDispatched bool = providerDispatched
            internal let TransportCancelled bool = transportCancelled
        }
    }
}
