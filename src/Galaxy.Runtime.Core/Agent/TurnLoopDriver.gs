package Galaxy.Runtime.Core

import Galaxy.Base.Network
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

internal sealed class TurnLoopDriver(events SessionEventCore, cancellation SessionTurnCancellation, clock TimeProvider) {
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
            let pending = RetryLoopAsync(work, context, cancellation, writer)
            let result = await pending.ConfigureAwait(false)
            if let failed = result as RetryResult.Failed {
                let reporting = EmitFailureAsync(writer, work, failed)
                await reporting.ConfigureAwait(false)
            }
            return result
        } finally {
            let end = AssistantTurnEndEventBuilder(context.TurnId).WithModel(work.Config.Model)
                .WithParentToolCallId(work.ParentToolCallId)
            await EmitAsync(writer, end, work.AgentId).ConfigureAwait(false)
        }
    }

    private async func RetryLoopAsync(work TurnRunWork, context TurnAttemptContext,
                                     cancellation RunCancellation, writer SessionEventCore.RunWriter) Task[RetryResult] {
        var current = context
        var budget = TurnRetryBudget()
        for {
            let pending = AttemptAsync(work, current, cancellation)
            let attempt = await pending.ConfigureAwait(false)
            if !cancellation.MainToken.IsCancellationRequested && current.AllowInlineSystem &&
                attempt.Result.Outcome is AttemptOutcome.ApiError api &&
                attempt.Result.InlineInstructionRejection is WireError rejection &&
                PlacementRetryDelay(current.Config, budget, rejection) is TimeSpan delay {
                let next = budget.TryRetry(current.Config, delay.TotalSeconds, processorRecovery: false)
                if current.Continuation.RetryBudgetRemaining && next != nil {
                    let retry = WaitForRetryAsync(work, current, cancellation, writer, delay)
                    await retry.ConfigureAwait(false)
                    if !cancellation.MainToken.IsCancellationRequested {
                        budget = next.Value
                        current = current with { AllowInlineSystem = false }
                        continue
                    }
                }
                if !cancellation.MainToken.IsCancellationRequested {
                    return RetryResult.Failed(AttemptResults.Exhaust(api, budget.Retries, TimeSpan.Zero),
                        api.Message, attempt.Result.Continuation)
                }
            }
            return FinishRetry(current, cancellation, attempt)
        }
    }

    private func FinishRetry(context TurnAttemptContext, cancellation RunCancellation, attempt AttemptResult) RetryResult {
        let state = attempt.Result.Continuation
        let observed = attempt.Result.Outcome
        let outcome = if cancellation.MainToken.IsCancellationRequested && !(observed is AttemptOutcome.UserAbort) {
            Abort(context).Outcome
        } else { observed }
        return switch outcome {
            case abort is AttemptOutcome.UserAbort: RetryResult.Failed(FailedRun.AbortedRun(abort),
                if abort.Source == TurnCancellationSource.Main || abort.ErrorText == nil {
                    InterfaceStrings.Format(StringKeys.S05_006, 1)
                } else { abort.ErrorText }, state, attempt.TransportSource == TurnCancellationSource.Main)
            case api is AttemptOutcome.ApiError: RetryResult.Failed(FailedRun.RawApiFailure(api), api.Message, state)
            case retry is AttemptOutcome.NonApiRetry: RetryResult.Failed(
                AttemptResults.Exhaust(retry, 0U, TimeSpan.Zero), retry.LastErrorMessage, state)
            case error is AttemptOutcome.NonRetryableError: RetryResult.Failed(
                FailedRun.InternalRunError(error), error.Message, state)
            default: RetryResult.Succeeded(outcome, state)
        }
    }

    private func PlacementRetryDelay(config TurnLoopConfig, budget TurnRetryBudget, error WireError) TimeSpan? {
        let headers = if error.Headers == nil { nil } else { ResponseMetadata(error.Headers) }
        let message = ProjectionField.Text(error.Error ?? default(JsonElement), "message") ?? ""
        if let policy = headers?.Get("x-should-retry") {
            for value in policy.Split(',') {
                if string.Equals(value.Trim(), "false", StringComparison.OrdinalIgnoreCase) { return nil }
            }
        }
        if message.Contains("credit balance is too low", StringComparison.OrdinalIgnoreCase) ||
            message.StartsWith("You have reached your specified", StringComparison.OrdinalIgnoreCase) { return nil }
        let maximum = TimeSpan.FromSeconds(config.RateLimitRetryPolicy.MaxRetryAfterSeconds)
        return RetryDelay.ApiBackoff(headers?.Get("retry-after-ms"), headers?.Get("retry-after"), int32(budget.Retries),
            clock, maximum, Random.Shared.NextDouble())
    }

    private async func WaitForRetryAsync(work TurnRunWork, context TurnAttemptContext, cancellation RunCancellation,
                                        writer SessionEventCore.RunWriter, delay TimeSpan) Task {
        let started = clock.GetTimestamp()
        try {
            let sleep = RetryDelay.SleepAsync(delay, clock, cancellation.MainToken)
            await sleep.ConfigureAwait(false)
        } catch (OperationCanceledException) {
            if !cancellation.MainToken.IsCancellationRequested { rethrow }
            let fields = Dictionary[string, JsonElement](StringComparer.Ordinal)
            fields.Add("activity", EventEmissionFields.StringValue("retry_backoff"))
            let elapsed = clock.GetElapsedTime(started).TotalMilliseconds.ToString(CultureInfo.InvariantCulture)
            fields.Add("elapsedMs", JsonElement.Parse(elapsed))
            fields.Add("turn", EventEmissionFields.StringValue(context.TurnId))
            if let model = context.Config.Model { fields.Add("model", EventEmissionFields.StringValue(model)) }
            let emission = writer.EmitAsync(EventEmission("agent.interrupted", EventEmissionFields.Payload(fields), AgentId: work.AgentId))
            await emission.ConfigureAwait(false)
            return
        }
        if cancellation.MainToken.IsCancellationRequested { return }
        let fields = Dictionary[string, JsonElement](StringComparer.Ordinal)
        fields.Add("turnId", EventEmissionFields.StringValue(context.TurnId))
        fields.Add("reason", EventEmissionFields.StringValue("api_error"))
        if let model = context.Config.Model { fields.Add("model", EventEmissionFields.StringValue(model)) }
        let emission = writer.EmitAsync(EventEmission("assistant.turn_retry", EventEmissionFields.Payload(fields), AgentId: work.AgentId))
        await emission.ConfigureAwait(false)
    }

    private async func AttemptAsync(work TurnRunWork, context TurnAttemptContext,
                                    cancellation RunCancellation) Task[AttemptResult] {
        let attempt = await DispatchAsync(work, context, cancellation).ConfigureAwait(false)
        if attempt.Skipped { return attempt }
        if let finish = work.FinishAttempt {
            let result = await finish(context, attempt.Result).ConfigureAwait(false)
            return AttemptResult(result, attempt.TransportSource)
        }
        return attempt
    }

    private async func DispatchAsync(work TurnRunWork, context TurnAttemptContext,
                                     cancellation RunCancellation) Task[AttemptResult] {
        using let attempt = cancellation.BeginAttempt()
        if cancellation.MainToken.IsCancellationRequested { return AttemptResult(Abort(context), Skipped: true) }
        try {
            let pending = work.Model.AttemptAsync(context, work.OnChunk ?? IgnoreChunk, attempt.HttpToken)
            let result = await pending.ConfigureAwait(false)
            return AttemptResult(result)
        } catch (OperationCanceledException) {
            if !attempt.HttpToken.IsCancellationRequested { rethrow }
            let origin = attempt.FiredSource
            let result = if origin == TurnCancellationSource.Main {
                Abort(context)
            } else { ModelAttemptResult(AttemptOutcome.SteeringInterrupted(nil, nil), context.Continuation) }
            return AttemptResult(result, origin)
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

    private data class AttemptResult(Result ModelAttemptResult, TransportSource TurnCancellationSource = TurnCancellationSource.None,
                                     Skipped bool = false)

    private abstract class RetryResult(continuation ContinuationState) {
        internal let Continuation ContinuationState = continuation
        internal sealed class Succeeded(outcome AttemptOutcome, continuation ContinuationState) : RetryResult(continuation) {
            internal let Outcome AttemptOutcome = outcome
        }
        internal sealed class Failed(failure FailedRun, message string, continuation ContinuationState, transportCancelled bool = false)
            : RetryResult(continuation) {
            internal let Failure FailedRun = failure
            internal let Message string = message
            internal let TransportCancelled bool = transportCancelled
        }
    }
}
