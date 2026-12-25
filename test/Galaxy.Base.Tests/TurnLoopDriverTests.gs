package Galaxy.Base.Tests

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Globalization
import System.IO.Pipelines
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class TurnLoopDriverTests {
    @Fact
    public async func CancelledBeforeAttemptAbortsWithoutProviderFailure() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        using let events = rig.Events.SubscribeBroadcast()
        let model = ScriptedModelClient(rig.Clock, Array.Empty[ModelScript]())
        var settled RunResult? = nil
        let work = Work(model) with { Settle = result -> {
            settled = result
            return Task.CompletedTask
        } }
        await rig.Cancellation.AbortAsync()
        let result = Assert.IsType[RunResult.Failed](await rig.Driver.RunAsync(work, run))
        let failure = Assert.IsType[FailedRun.AbortedRun](result.Failure)
        let abort = Assert.IsType[AttemptOutcome.UserAbort](failure.LastAttempt)
        Assert.Equal(TurnCancellationSource.Main, abort.Source)
        Assert.Null(abort.ResultClass)
        Assert.Equal("Error: Request was aborted.", result.Message)
        Assert.Same(result, settled)
        Assert.Empty(model.Calls)
        AssertPairs(rig, []string{"0"})
        Assert.True(events.TryRead(out let start))
        Assert.True(events.TryRead(out let end))
        Assert.Equal("assistant.turn_start", start.Type)
        Assert.Equal("assistant.turn_end", end.Type)
        Assert.False(events.TryRead(out _))
    }

    @Fact
    public async func DispatchedApiFailureStillReportsProviderFailure() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        using let events = rig.Events.SubscribeBroadcast()
        let error = AttemptOutcome.ApiError("invalid_request", JsonElement.Parse("{\"status\":400}"),
            nil, nil, false, false, false, nil, "Provider rejected the request.")
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(error)})
        let result = Assert.IsType[RunResult.Failed](await rig.Driver.RunAsync(Work(model), run))
        let failure = Assert.IsType[FailedRun.RawApiFailure](result.Failure)
        Assert.Equal("invalid_request", failure.LastAttempt.ResultClass)
        Assert.Single(model.Calls)
        Assert.True(events.TryRead(out let start))
        Assert.True(events.TryRead(out let failed))
        Assert.True(events.TryRead(out let end))
        Assert.Equal("assistant.turn_start", start.Type)
        Assert.Equal("model.call_failure", failed.Type)
        Assert.Equal("api", failed.Snapshot().Data.GetProperty("failureKind").GetString())
        Assert.Equal("assistant.turn_end", end.Type)
        Assert.False(events.TryRead(out _))
    }

    @Fact
    public async func InterruptCancelsOnlyTheCurrentHttpRegistration() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let delay = ModelStep.Delay(TimeSpan.FromMinutes(1))
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil), []ModelStep{delay}),
            ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let observed = TaskCompletionSource[AttemptOutcome](TaskCreationOptions.RunContinuationsAsynchronously)
        let work = Work(model) with { FinishAttempt = (_, result) -> {
            let _ = observed.TrySetResult(result.Outcome)
            return Task.FromResult(result)
        } }
        let completion = rig.Driver.RunAsync(work, run)
        let requestToken = await delay.NextArmingAsync()
        await rig.Cancellation.InterruptAttemptAsync()
        Assert.IsType[AttemptOutcome.SteeringInterrupted](await observed.Task)
        Assert.IsType[RunResult.Completed](await completion)
        Assert.True(requestToken.IsCancellationRequested)
        Assert.False(run.MainToken.IsCancellationRequested)
        Assert.Equal(2, model.Calls.Length)
        AssertPairs(rig, []string{"0", "1"})
    }

    @Fact
    public async func UserAbortReportsMainSourceAndLetsTheAttemptFinish() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        using let events = rig.Events.SubscribeBroadcast()
        let delay = ModelStep.Delay(TimeSpan.FromMinutes(1))
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let finish = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil), []ModelStep{delay})
        })
        let work = Work(model) with { FinishAttempt = async (_, result) -> {
            entered.SetResult()
            await finish.Task
            return result
        } }
        let completion = rig.Driver.RunAsync(work, run)
        let requestToken = await delay.NextArmingAsync()
        await rig.Cancellation.AbortAsync()
        await entered.Task
        try {
            Assert.False(completion.IsCompleted)
            Assert.True(requestToken.IsCancellationRequested)
            Assert.Single(rig.Events.Read(nil, 10))
        } finally { finish.SetResult() }
        let result = Assert.IsType[RunResult.Failed](await completion)
        let abort = Assert.IsType[AttemptOutcome.UserAbort](result.Failure.LastAttempt)
        Assert.Equal("Request was aborted.", abort.ErrorText)
        Assert.Equal("Error: Request was aborted.", result.Message)
        Assert.Equal(TurnCancellationSource.Main, abort.Source)
        Assert.True(run.MainToken.IsCancellationRequested)
        AssertPairs(rig, []string{"0"})
        Assert.True(events.TryRead(out let start))
        Assert.True(events.TryRead(out let failure))
        Assert.True(events.TryRead(out let end))
        Assert.Equal("assistant.turn_start", start.Type)
        Assert.Equal("model.call_failure", failure.Type)
        Assert.Equal(result.Message, failure.Snapshot().Data.GetProperty("errorMessage").GetString())
        Assert.Equal("transport", failure.Snapshot().Data.GetProperty("failureKind").GetString())
        Assert.Equal("assistant.turn_end", end.Type)
    }

    @Fact
    public async func MainAbortWinsWhenInterruptionCancelsHttpFirst() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let blocked = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let mainCallback = run.MainToken.Register(() -> {
            blocked.SetResult()
            release.Task.GetAwaiter().GetResult()
        })
        let delay = ModelStep.Delay(TimeSpan.FromMinutes(1))
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil), []ModelStep{delay})
        })
        let seen = TaskCompletionSource[AttemptOutcome](TaskCreationOptions.RunContinuationsAsynchronously)
        let work = Work(model) with { FinishAttempt = (_, result) -> {
            seen.SetResult(result.Outcome)
            return Task.FromResult(result)
        } }
        let completed = rig.Driver.RunAsync(work, run)
        let _ = await delay.NextArmingAsync()
        let abort = rig.Cancellation.AbortAsync()
        try {
            await blocked.Task
            Assert.True(run.MainToken.IsCancellationRequested)
            await rig.Cancellation.InterruptAttemptAsync()
            let observed = Assert.IsType[AttemptOutcome.UserAbort](await seen.Task)
            Assert.Equal(TurnCancellationSource.Main, observed.Source)
        } finally { release.SetResult() }
        await abort
        let result = Assert.IsType[RunResult.Failed](await completed)
        let failure = Assert.IsType[FailedRun.AbortedRun](result.Failure)
        let outcome = Assert.IsType[AttemptOutcome.UserAbort](failure.LastAttempt)
        Assert.Equal(TurnCancellationSource.Main, outcome.Source)
        Assert.Single(model.Calls)
        AssertPairs(rig, []string{"0"})
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func MainAbortWinsAtCompletionHandoffAfterInterruptionWasChosen(dispatched bool) Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        using let events = rig.Events.SubscribeBroadcast()
        let timeout = TimeSpan.FromSeconds(10)
        let delay = ModelStep.Delay(TimeSpan.FromMinutes(1))
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil), []ModelStep{delay})
        }, markDispatched: dispatched)
        rig.Driver.BeforeFinishAttemptForTest = outcome -> {
            Assert.IsType[AttemptOutcome.SteeringInterrupted](outcome)
            run.RequestCancellation()
        }
        var completedWith AttemptOutcome? = nil
        let work = Work(model) with { FinishAttempt = (_, result) -> {
            completedWith = result.Outcome
            return Task.FromResult(result)
        } }
        let completion = rig.Driver.RunAsync(work, run)
        let _ = await delay.NextArmingAsync().AsTask().WaitAsync(timeout)
        await rig.Cancellation.InterruptAttemptAsync()
        let failed = Assert.IsType[RunResult.Failed](await completion.WaitAsync(timeout))
        let observed = Assert.IsType[AttemptOutcome.UserAbort](completedWith)
        Assert.Equal(TurnCancellationSource.Main, observed.Source)
        Assert.Same(observed, Assert.IsType[FailedRun.AbortedRun](failed.Failure).LastAttempt)
        Assert.True(events.TryRead(out let start))
        Assert.Equal("assistant.turn_start", start.Type)
        if dispatched {
            Assert.True(events.TryRead(out let failure))
            Assert.Equal("model.call_failure", failure.Type)
            Assert.Equal("transport", failure.Snapshot().Data.GetProperty("failureKind").GetString())
        }
        Assert.True(events.TryRead(out let end))
        Assert.Equal("assistant.turn_end", end.Type)
        Assert.False(events.TryRead(out _))
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(true, true)
    public async func ClosingSessionKeepsTheAdmittedTurnWriterUntilTurnEnd(disconnectOwner bool, retain bool) Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        let clock = ManualTimeProvider()
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        using let connection = engine.OpenConnection(authenticated: true)
        if !disconnectOwner {
            let _ = connection.StartWriter(FramingSelector.Create(FramingKind.Ndjson, Pipe().Reader),
                InProcessFrameSink(_ -> {}), error -> { throw error })
        }
        using let session = engine.OpenSession(CancellationToken.None, owner: connection, suppressStart: true)
        let route = session.Route!!
        using let retention = if retain { engine.Routes.TryReference(route.Key, retain: true)!! } else { nil }
        using let admission = engine.Routes.TryAdmit(route.Key)!!
        let delay = ModelStep.Delay(TimeSpan.FromMinutes(1))
        let model = ScriptedModelClient(clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil), []ModelStep{delay})
        })
        let finishing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let work = Work(model) with { FinishAttempt = async (_, result) -> {
            finishing.SetResult()
            await release.Task
            return result
        } }
        Assert.True(route.TurnDriver.TryEnqueue(work))
        let drain = route.TurnDriver.DrainQueueAsync()
        let http = await delay.NextArmingAsync()
        try {
            if disconnectOwner {
                connection.Dispose()
                // Barrier for the retirement claim, which must not wait on the run.
                let _ = await engine.Routes.Lifecycle.RunSessionAsync[bool](session.PublicId, false, true,
                    _ -> Task.FromResult(true), CancellationToken.None)
                if retain {
                    Assert.False(session.IsClosing)
                    Assert.False(http.IsCancellationRequested)
                    session.Dispose()
                }
            } else { session.Dispose() }
            Assert.True(session.IsClosing)
            await finishing.Task
            Assert.False(route.TurnDriver.TryEnqueue(work))
            Assert.False(session.CloseCompletion.IsCompleted)
            Assert.True(engine.Routes.IsRegistered(route.Key))
        } finally { release.SetResult() }
        Assert.IsType[QueueDrainResult.Aborted](await drain)
        Assert.False(session.CloseCompletion.IsCompleted)
        admission.Dispose()
        await session.CloseCompletion.WaitAsync(TimeSpan.FromSeconds(15))
        Assert.False(engine.Routes.IsRegistered(route.Key))
        AssertPairs(route.Events, []string{"0"})
    }

    @Fact
    public async func AwaitedCloseFromTurnCallbacksIsRejectedWithoutClosingTheSession() Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        let clock = ManualTimeProvider()
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let route = session.Route!!
        let model = ScriptedModelClient(clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        let work = Work(model) with {
            FinishAttempt = async (_, result) -> {
                let closing = session.DisposeAsync(clock).AsTask()
                Assert.True(closing.IsCompleted)
                let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> closing)
                return result
            },
            Settle = async (_) -> {
                let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> {
                    let closing = session.ShutdownAsync(SessionShutdownKind.ServerShutdown, CancellationToken.None)
                    Assert.True(closing.IsCompleted)
                    return closing
                })
                Assert.False(session.IsClosing)
                session.Dispose()
                Assert.False(session.CloseCompletion.IsCompleted)
            }
        }
        Assert.True(route.TurnDriver.TryEnqueue(work))
        let aborted = Assert.IsType[QueueDrainResult.Aborted](await route.TurnDriver.DrainQueueAsync())
        Assert.IsType[RunResult.Completed](Assert.Single(aborted.Runs))
        await session.CloseCompletion
        AssertPairs(route.Events, []string{"0"})
    }

    @Fact
    public async func AbortDuringSuccessfulCompletionDoesNotStartTheNextQueuedRun() Task {
        using let rig = Rig()
        using let events = rig.Events.SubscribeBroadcast()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil)), ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let work = Work(model) with { FinishAttempt = async (_, result) -> {
            entered.SetResult()
            await release.Task
            return result
        } }
        Assert.True(rig.Driver.TryEnqueue(work))
        Assert.True(rig.Driver.TryEnqueue(Work(model)))
        let drain = rig.Driver.DrainQueueAsync()
        await entered.Task
        try { await rig.Cancellation.AbortAsync() } finally { release.SetResult() }
        let aborted = Assert.IsType[QueueDrainResult.Aborted](await drain)
        let failed = Assert.IsType[RunResult.Failed](Assert.Single(aborted.Runs))
        Assert.IsType[AttemptOutcome.UserAbort](failed.Failure.LastAttempt)
        Assert.Single(model.Calls)
        AssertPairs(rig, []string{"0"})
        Assert.True(events.TryRead(out let start))
        Assert.True(events.TryRead(out let failure))
        Assert.True(events.TryRead(out let end))
        Assert.Equal("assistant.turn_start", start.Type)
        Assert.Equal("model.call_failure", failure.Type)
        let data = failure.Snapshot().Data
        Assert.Equal(failed.Message, data.GetProperty("errorMessage").GetString())
        Assert.False(data.TryGetProperty("failureKind", out _))
        Assert.Equal("assistant.turn_end", end.Type)
        Assert.False(events.TryRead(out _))
        Assert.Single(Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync()).Runs)
    }

    @Fact
    public async func AbortDuringSettlementStopsTheDrainWithoutChangingTheCompletedRun() Task {
        using let rig = Rig()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil)), ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let settling = TaskCompletionSource[RunResult](TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let work = Work(model) with { Settle = async (result) -> {
            settling.SetResult(result)
            await release.Task
        } }
        Assert.True(rig.Driver.TryEnqueue(work))
        Assert.True(rig.Driver.TryEnqueue(Work(model)))
        let drain = rig.Driver.DrainQueueAsync()
        let recorded = await settling.Task
        try { await rig.Cancellation.AbortAsync() } finally { release.SetResult() }
        let aborted = Assert.IsType[QueueDrainResult.Aborted](await drain)
        let completed = Assert.IsType[RunResult.Completed](Assert.Single(aborted.Runs))
        Assert.Same(recorded, completed)
        Assert.Single(model.Calls)
        AssertPairs(rig, []string{"0"})
        Assert.Single(Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync()).Runs)
    }

    @Fact
    public async func SetupAndLifecycleCancellationAreIndependentOfTheRun() Task {
        using let rig = Rig()
        let setup = rig.Cancellation.BeginSetup()
        let lifecycle = rig.Cancellation.BeginLifecycleWork()
        await rig.Cancellation.AbortAsync(preserveLifecycle: true)
        Assert.True(setup.IsCancellationRequested)
        Assert.False(lifecycle.IsCancellationRequested)
        let nextSetup = rig.Cancellation.BeginSetup()
        using let run = rig.Cancellation.BeginRun()
        await rig.Cancellation.AbortAsync()
        Assert.True(run.MainToken.IsCancellationRequested)
        Assert.True(lifecycle.IsCancellationRequested)
        Assert.False(nextSetup.IsCancellationRequested)
    }

    @Fact
    public async func AnUnrelatedCancellationExceptionDoesNotBecomeAUserAbort() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let unrelated = OperationCanceledException()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil), []ModelStep{ModelStep.Error(() -> unrelated)})
        })
        let failure = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> rig.Driver.RunAsync(Work(model), run))
        Assert.Same(unrelated, failure)
        AssertPairs(rig, []string{"0"})
    }

    @Fact
    public async func ScriptedChunksAndDelayUseOnlyTheManualClock() Task {
        using let rig = Rig()
        let delay = ModelStep.Delay(TimeSpan.FromSeconds(5))
        let chunks = StreamingChunkBuilder("script")
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil), []ModelStep{
                ModelStep.Chunk(chunks.Build(true, content: "first")),
                delay,
                ModelStep.Chunk(chunks.Build(true, content: "second")),
                delay
            })
        })
        let seen = List[string?]()
        Assert.True(rig.Driver.TryEnqueue(Work(model) with { OnChunk = chunk -> {
            seen.Add(chunk.Content)
            return ValueTask.CompletedTask
        } }))
        let drained = rig.Driver.DrainQueueAsync()
        let _ = await delay.NextArmingAsync()
        Assert.IsType[QueueDrainResult.Busy](await rig.Driver.DrainQueueAsync())
        rig.Clock.Advance(TimeSpan.FromSeconds(4))
        Assert.Equal("first", Assert.Single(seen))
        Assert.False(drained.IsCompleted)
        rig.Clock.Advance(TimeSpan.FromSeconds(1))
        let _ = await delay.NextArmingAsync()
        Assert.False(drained.IsCompleted)
        rig.Clock.Advance(TimeSpan.FromSeconds(5))
        let result = Assert.IsType[QueueDrainResult.Drained](await drained)
        Assert.IsType[RunResult.Completed](Assert.Single(result.Runs))
        Assert.Equal([]string?{"first", "second"}, seen.ToArray())
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func RetryUsesContinuationReturnedByFinishAttempt(allowRetry bool) Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let streamed = ContinuationState(InterruptedReplyPrefix: "partial reply")
        let processed = streamed with { InterruptedReplyPrefix = "processed partial reply", RetryBudgetRemaining = allowRetry }
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.NonApiRetry(nil, 0.0, "streaming_error", "stream interrupted"), Continuation: streamed),
            ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let work = Work(model) with { FinishAttempt = (_, result) ->
            Task.FromResult(if result.Outcome is AttemptOutcome.NonApiRetry { result with { Continuation = processed } } else { result }) }
        let result = await rig.Driver.RunAsync(work, run)
        if allowRetry {
            Assert.IsType[RunResult.Completed](result)
            Assert.Equal(2, model.Calls.Length)
            Assert.Same(processed, model.Calls[1].Continuation)
        } else {
            let failed = Assert.IsType[RunResult.Failed](result)
            Assert.Equal(0U, Assert.IsType[FailedRun.RetriesExhausted](failed.Failure).RetryCount)
            Assert.Single(model.Calls)
        }
        Assert.Same(processed, result.Continuation)
    }

    @Fact
    public async func FailureReturnedByFinishAttemptIsReportedBeforeRetry() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        using let events = rig.Events.SubscribeBroadcast()
        let first = AttemptOutcome.ResponseEmitted(nil)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(first), ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let error = AttemptOutcome.NonApiRetry(nil, 0.0, "streaming_error", "completion failed")
        let work = Work(model) with { FinishAttempt = (_, result) ->
            Task.FromResult(if Object.ReferenceEquals(result.Outcome, first) { result with { Outcome = error } } else { result }) }

        Assert.IsType[RunResult.Completed](await rig.Driver.RunAsync(work, run))
        Assert.Equal(2, model.Calls.Length)
        Assert.True(events.TryRead(out let start))
        Assert.True(events.TryRead(out let failure))
        Assert.True(events.TryRead(out let retry))
        Assert.Equal("assistant.turn_start", start.Type)
        Assert.Equal("model.call_failure", failure.Type)
        Assert.Equal("completion failed", failure.Snapshot().Data.GetProperty("errorMessage").GetString())
        Assert.Equal("assistant.turn_retry", retry.Type)
    }

    @Fact
    public async func RollsOverWithoutACapAndStopsWhenDelayExceedsBudget() Task {
        using let rig = Rig()
        let state = ContinuationState(ConsecutiveEmptyResponses: 2U, RetryBudgetRemaining: false)
        let error = AttemptOutcome.NonApiRetry(nil, 20.0, "test-retry", "retryable error")
        let scripts = List[ModelScript]()
        for i in Enumerable.Range(0, 100) {
            scripts.Add(ModelScript(AttemptOutcome.ContinuationAdded(nil), Continuation: state))
        }
        scripts.Add(ModelScript(error))
        let model = ScriptedModelClient(rig.Clock, scripts)
        var settled bool = false
        let work = Work(model)
        Assert.True(rig.Driver.TryEnqueue(work with {
            Config = work.Config with { InitialTurnCount = 6U,
                RateLimitRetryPolicy = work.Config.RateLimitRetryPolicy with { MaxRetryAfterSeconds = 10.0 } },
            Settle = _ -> {
                AssertPairs(rig, Enumerable.Range(7, 101).Select(n -> n.ToString(CultureInfo.InvariantCulture)).ToArray())
                settled = true
                return Task.CompletedTask
            }
        }))
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        let result = Assert.IsType[RunResult.Failed](Assert.Single(drained.Runs))
        let failure = Assert.IsType[FailedRun.RetriesExhausted](result.Failure)
        Assert.Same(error, failure.LastAttempt)
        Assert.Equal(0U, failure.RetryCount)
        Assert.Equal(TimeSpan.Zero, failure.TotalWait)
        Assert.Equal("Error: Failed to get response from the AI model; retried 0 times (total retry wait time: 0.00 seconds)" +
            " Last error: retryable error", result.Message)
        Assert.Equal(101, model.Calls.Length)
        Assert.True(model.Calls[1].Continuation.RetryBudgetRemaining)
        Assert.Equal(2U, model.Calls[1].Continuation.ConsecutiveEmptyResponses)
        Assert.True(settled)
    }

    private func AssertPairs(rig Rig, ids []string) -> AssertPairs(rig.Events, ids)

    private func AssertPairs(events SessionEventCore, ids []string) {
        let records = events.Read(nil, 1000)
        Assert.Equal(ids.Length * 2, records.Length)
        for i in Enumerable.Range(0, ids.Length) {
            let start = records[2 * i]
            let end = records[2 * i + 1]
            Assert.Equal("assistant.turn_start", start.Type)
            Assert.Equal("assistant.turn_end", end.Type)
            Assert.Equal(ids[i], start.Snapshot().Data.GetProperty("turnId").GetString())
            Assert.Equal(ids[i], end.Snapshot().Data.GetProperty("turnId").GetString())
        }
    }

    private func Work(model ScriptedModelClient) TurnRunWork ->
        TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState())

    private sealed class Rig : IDisposable {
        internal let Clock ManualTimeProvider = ManualTimeProvider()
        internal let Cancellation SessionTurnCancellation = SessionTurnCancellation()
        internal let Events SessionEventCore
        internal let Driver TurnLoopDriver

        internal init() {
            let key = RegistryKey.Issue("turns")
            Events = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(Clock), Clock, () -> true)
            Driver = TurnLoopDriver(Events, Cancellation, Clock)
        }

        public func Dispose() {
            Cancellation.Dispose()
            Events.Dispose()
        }
    }
}
