package Galaxy.Base.Tests

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Globalization
import System.Linq
import System.Threading
import System.Threading.Tasks
import Xunit

public class TurnLoopDriverTests {
    @Fact
    public async func CancelledBeforeAttemptDoesNotDispatch() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let model = ScriptedModelClient(rig.Clock, Array.Empty[ModelScript]())
        await rig.Cancellation.AbortAsync()
        let result = Assert.IsType[RunResult.Failed](await rig.Driver.RunAsync(Work(model), run))
        let abort = Assert.IsType[AttemptOutcome.UserAbort](result.Failure.LastAttempt)
        Assert.Equal(TurnCancellationSource.Main, abort.Source)
        Assert.Equal("Error: Request was aborted.", result.Message)
        Assert.Empty(model.Calls)
        AssertPairs(rig, []string{"0"})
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
        let requestToken = await delay.Armed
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
        let requestToken = await delay.Armed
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
        Assert.Equal("assistant.turn_end", end.Type)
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
                ModelStep.Chunk(chunks.Build(true, content: "second"))
            })
        })
        let seen = List[string?]()
        Assert.True(rig.Driver.TryEnqueue(Work(model) with { OnChunk = chunk -> {
            seen.Add(chunk.Content)
            return ValueTask.CompletedTask
        } }))
        let drained = rig.Driver.DrainQueueAsync()
        let _ = await delay.Armed
        Assert.IsType[QueueDrainResult.Busy](await rig.Driver.DrainQueueAsync())
        rig.Clock.Advance(TimeSpan.FromSeconds(4))
        Assert.Equal("first", Assert.Single(seen))
        Assert.False(drained.IsCompleted)
        rig.Clock.Advance(TimeSpan.FromSeconds(1))
        let result = Assert.IsType[QueueDrainResult.Drained](await drained)
        Assert.IsType[RunResult.Completed](Assert.Single(result.Runs))
        Assert.Equal([]string?{"first", "second"}, seen.ToArray())
    }

    @Fact
    public async func RollsOverWithoutACapAndStopsOnTheFirstRetryOutcome() Task {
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
            Config = work.Config with { InitialTurnCount = 6U },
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
        Assert.Equal(101, model.Calls.Length)
        Assert.True(model.Calls[1].Continuation.RetryBudgetRemaining)
        Assert.Equal(2U, model.Calls[1].Continuation.ConsecutiveEmptyResponses)
        Assert.True(settled)
    }

    private func AssertPairs(rig Rig, ids []string) {
        let records = rig.Events.Read(nil, 1000)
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
            Driver = TurnLoopDriver(key.Id, Events, Cancellation)
        }

        public func Dispose() {
            Cancellation.Dispose()
            Events.Dispose()
        }
    }
}
