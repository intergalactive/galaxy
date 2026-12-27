package Galaxy.Base.Tests

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Network
import Galaxy.Base.Protocol
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Providers
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.IO.Pipelines
import System.Linq
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class TurnLoopDriverTests {
    @Fact
    public async func ReusesPreparedPromptAndToolsAcrossRunsAtDifferentTimes() Task {
        let clock = ManualTimeProvider()
        let environment = Dictionary[string, string?]()
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock,
            knobs: EnvironmentKnobRegistry(LogEnvironment(environment), clock))
        let options = JsonElement.Parse("{\"clientName\":\"test\",\"model\":\"x/sonnet\",\"systemMessage\":{\"content\":\"host content\"}," +
            "\"providers\":[{\"name\":\"x\",\"type\":\"anthropic\",\"baseUrl\":\"https://api.anthropic.com\",\"apiKey\":\"fixture\"}]," +
            "\"models\":[{\"provider\":\"x\",\"id\":\"sonnet\",\"systemMessage\":{\"content\":" +
            "[{\"content\":\"model first\",\"isStatic\":true},{\"content\":\"model second\"}]}}]}")
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, suppressStart: true)
        let route = session.Route!!
        let driver = route.TurnDriver
        let model = ScriptedModelClient(clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil)), ModelScript(AttemptOutcome.ResponseEmitted(nil)),
            ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let work = Work(model)
        Assert.True(driver.TryEnqueue(work with { InteractionId = "first" }))
        Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())
        clock.Advance(TimeSpan.FromDays(1))
        Assert.True(driver.TryEnqueue(work with { InteractionId = "second" }))
        Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())

        let first = model.Calls[0].PreparedPrompt!!
        let second = model.Calls[1].PreparedPrompt!!
        Assert.Same(first, second)
        Assert.EndsWith("model first\n\nmodel second", first.SystemMessage)
        Assert.DoesNotContain("host content", first.SystemMessage)
        Assert.Null(first.Tools)
        let prompts = route.Events.Read(nil, 100).Where(record -> record.Type == "system.message").ToArray()
        Assert.Equal(2, prompts.Length)
        let left = prompts[0].Snapshot()
        let right = prompts[1].Snapshot()
        Assert.NotEqual(left.Timestamp, right.Timestamp)
        Assert.Equal(Encoding.UTF8.GetBytes(left.Data.GetProperty("content").GetString()!!),
            Encoding.UTF8.GetBytes(right.Data.GetProperty("content").GetString()!!))
        Assert.Equal("first", left.Data.GetProperty("interactionId").GetString())
        Assert.Equal("second", right.Data.GetProperty("interactionId").GetString())
        let projection = route.Events.ReadConversation()
        Assert.Empty(projection.ChatMessages)
        let projected = Assert.Single(projection.SystemContextMessages).Value
        Assert.Equal("second", projected.InteractionId)
        Assert.Equal("test", projected.Metadata.GetValueOrDefault().GetProperty("variables").GetProperty("gitCommitTrailer")
            .GetProperty("clientName").GetString())

        environment["GH_HOST"] = "github.fixture.test"
        Assert.True(driver.TryEnqueue(work with { InteractionId = "different-host" }))
        Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())
        let third = model.Calls[2].PreparedPrompt!!
        Assert.NotEqual(second.Fingerprint, third.Fingerprint)
        Assert.Equal(second.SystemMessage, third.SystemMessage)
    }

    @Fact
    public async func PreparedPromptRedactsBeforeEscapingAndRespondsToNewRegistrations() Task {
        let clock = ManualTimeProvider()
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock, knobs: EmptyKnobs(clock))
        let options = JsonElement.Parse("{\"model\":\"x/model<&fixture\",\"coauthor\":{\"login\":\"invalid login\",\"email\":\"bad\"}," +
            "\"systemMessage\":{\"content\":[{\"content\":\"host first\"},{\"content\":\"host second\"}]}," +
            "\"providers\":[{\"name\":\"x\",\"type\":\"anthropic\",\"baseUrl\":\"https://api.anthropic.com\",\"apiKey\":\"fixture-key\"}]," +
            "\"models\":[{\"provider\":\"x\",\"id\":\"model<&fixture\",\"name\":\"Display name<&fixture\"}]}")
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, suppressStart: true)
        let route = session.Route!!
        let driver = route.TurnDriver
        let model = ScriptedModelClient(clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil)), ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })

        using let id = process.Redaction.Register("model<&fixture")
        Assert.True(driver.TryEnqueue(Work(model)))
        Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())
        let first = model.Calls[0].PreparedPrompt!!
        Assert.Contains("id=\"x/******\"", first.SystemMessage)
        Assert.Contains("Display name&lt;&amp;fixture", first.SystemMessage)
        Assert.EndsWith("host first\n\nhost second", first.SystemMessage)

        Assert.True(process.Redaction.AddClientValues([]string{"name<&fixture"}))
        Assert.True(driver.TryEnqueue(Work(model)))
        Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())
        let second = model.Calls[1].PreparedPrompt!!
        Assert.NotEqual(first.Fingerprint, second.Fingerprint)
        Assert.Contains("name=\"Display ******\"", second.SystemMessage)
        Assert.DoesNotContain("name&lt;&amp;fixture", second.SystemMessage)
        let records = route.Events.Read(nil, 100).Where(record -> record.Type == "system.message").ToArray()
        Assert.Equal(2, records.Length)
        Assert.Equal(first.SystemMessage, records[0].Snapshot().Data.GetProperty("content").GetString())
        let published = records[1].Snapshot().Data
        Assert.Equal(second.SystemMessage, published.GetProperty("content").GetString())
        Assert.False(published.GetProperty("metadata").GetProperty("variables").GetProperty("gitCommitTrailer")
            .TryGetProperty("coauthor", out _))
    }

    @Theory
    @InlineData("system")
    @InlineData("developer")
    public async func PreparedPromptUsesPublicationMatcherWithoutRedactingTheFixedRole(role string) Task {
        let clock = ManualTimeProvider()
        let filter = RedactionFilter(clock)
        using let roleLease = filter.Register(role)
        var captured = false
        var registered = false
        let inputs = PromptCapture(JsonElement.Parse("{\"assembler\":{\"currentWorkingDirectory\":\"/work\",\"osType\":\"linux\"," +
            "\"modelId\":\"fixture\",\"modelDisplayName\":\"late<&secret\",\"systemMessageContent\":\"host $role\"}," +
            "\"variables\":{\"gitCommitTrailer\":{\"sessionId\":\"session\",\"clientName\":\"client $role\"}}}"))
        using let events = SessionEventCore(RegistryKey("fixture", 1), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true, redaction: filter, stamp: emission -> {
                if emission.Type == "system.message" {
                    Assert.True(captured)
                    registered = filter.AddClientValues([]string{"late<&secret"})
                }
                return emission.Data
            })
        using let cancellation = SessionTurnCancellation()
        let driver = TurnLoopDriver(events, cancellation, clock, (_, _, _) -> {
            captured = true
            return inputs
        })
        let model = ScriptedModelClient(clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        Assert.True(driver.TryEnqueue(Work(model)))
        let drained = Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())
        Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs))
        Assert.True(registered)
        let content = model.Calls[0].PreparedPrompt!!.SystemMessage
        Assert.Contains("name=\"******\"", content)
        Assert.DoesNotContain("late&lt;&amp;secret", content)
        Assert.EndsWith("host ******", content)
        let data = Assert.Single(events.Read(nil, 100).Where(record -> record.Type == "system.message")).Snapshot().Data
        Assert.Equal("system", data.GetProperty("role").GetString())
        Assert.Equal(content, data.GetProperty("content").GetString())
        Assert.Equal("client ******", data.GetProperty("metadata").GetProperty("variables")
            .GetProperty("gitCommitTrailer").GetProperty("clientName").GetString())
    }

    @Fact
    public async func PreparedPromptUsesTheSameAvailableDefaultOfferingAsInference() Task {
        let clock = ManualTimeProvider()
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(offline: true, offlineAllowedHosts: []string{"second.invalid"}),
            clock: clock, knobs: EmptyKnobs(clock))
        let options = JsonElement.Parse("{\"providers\":[" +
            "{\"name\":\"first\",\"type\":\"anthropic\",\"baseUrl\":\"https://first.invalid\",\"apiKey\":\"first-fixture-key\"}," +
            "{\"name\":\"second\",\"type\":\"anthropic\",\"baseUrl\":\"https://second.invalid\",\"apiKey\":\"second-fixture-key\"}]," +
            "\"models\":[{\"provider\":\"first\",\"id\":\"claude-sonnet-5.5\",\"name\":\"Unavailable default\"," +
            "\"systemMessage\":{\"content\":\"wrong offering\"}},{\"provider\":\"second\",\"id\":\"claude-sonnet-5.5\"," +
            "\"name\":\"Available default\",\"systemMessage\":{\"content\":\"right offering\"}}]}")
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, suppressStart: true)
        Assert.Equal("default", session.ModelSelection.Source)
        Assert.Null(session.Providers.ResolveModel("claude-sonnet-5.5"))
        using let turn = engine.Fetch.CreateProviderTurn(session.Providers, session.ModelSelection,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()))
        Assert.Equal("second", turn.Model.Provider!!.Id)
        let driver = session.Route!!.TurnDriver
        let model = ScriptedModelClient(clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        Assert.True(driver.TryEnqueue(Work(model)))
        Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())
        let prompt = model.Calls[0].PreparedPrompt!!.SystemMessage
        Assert.Contains("name=\"Available default\"", prompt)
        Assert.EndsWith("right offering", prompt)
    }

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
        Assert.True(events.TryRead(out let terminal))
        Assert.Equal("session.error", terminal.Type)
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
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock, knobs: EmptyKnobs(clock))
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
        AssertPairs(route.Events, []string{"0"}, prepared: true, terminal: disconnectOwner && !retain)
    }

    @Fact
    public async func AwaitedCloseFromTurnCallbacksIsRejectedWithoutClosingTheSession() Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        let clock = ManualTimeProvider()
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock, knobs: EmptyKnobs(clock))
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
        AssertPairs(route.Events, []string{"0"}, prepared: true)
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
    public async func RateLimitExhaustionUsesOnlyActualBackoffAndTheCatalogFormat() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        using let events = rig.Events.SubscribeBroadcast()
        let clock = RetryClock(rig.Clock)
        let driver = TurnLoopDriver(rig.Events, rig.Cancellation, clock)
        let error = ApiError(429)
        let model = ScriptedModelClient(rig.Clock, Enumerable.Repeat(ModelScript(error), 6))
        let work = Work(model)
        let pending = driver.RunAsync(work with { Config = work.Config with { Model = "fixture" } }, run)
        var total = TimeSpan.Zero
        for nominalMs in []int32{6000, 7000, 9000, 13000, 21000} {
            let delay = await clock.NextDelayAsync()
            Assert.InRange(delay.Ticks / TimeSpan.TicksPerMillisecond, int64(nominalMs * 8 / 10), int64(nominalMs * 12 / 10))
            total += delay
            rig.Clock.Advance(delay)
        }
        let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TimeSpan.FromSeconds(10)))
        let exhaustion = Assert.IsType[FailedRun.RetriesExhausted](failed.Failure)
        Assert.Equal(5U, exhaustion.RetryCount)
        Assert.Equal(total, exhaustion.TotalWait)
        let seconds = total.TotalSeconds.ToString("F2", CultureInfo.InvariantCulture)
        let summary = InterfaceStrings.Format(StringKeys.S05_003, []StringSlot{
            StringSlot("retries", "5"), StringSlot("seconds", seconds), StringSlot("last error", "provider failed")
        })
        let formatted = InterfaceStrings.Format(StringKeys.S05_004, []StringSlot{StringSlot("message value", summary)}) +
            InterfaceStrings.Format(StringKeys.S05_004, 1, []StringSlot{StringSlot("last API error message", "provider failed")})
        Assert.Equal("Error: Failed to get response from the AI model; retried 5 times (total retry wait time: $seconds seconds)" +
            " Last error: provider failed (Cause: provider failed)", formatted)
        Assert.Equal(formatted, failed.Message)
        Assert.Same(work.Continuation, failed.Continuation)
        Assert.Equal(6, model.Calls.Length)
        Assert.All(model.Calls, call -> {
            Assert.Equal("0", call.TurnId)
            Assert.Same(model.Calls[0].Conversation, call.Conversation)
            Assert.False(call.OmitHistoricalBinaries)
        })
        var retries = 0
        while events.TryRead(out let record) {
            if record.Type != "assistant.turn_retry" { continue }
            let snapshot = record.Snapshot()
            Assert.True(record.Ephemeral)
            Assert.Equal("0", snapshot.Data.GetProperty("turnId").GetString())
            Assert.Equal("fixture", snapshot.Data.GetProperty("model").GetString())
            Assert.Equal("rate_limit", snapshot.Data.GetProperty("reason").GetString())
            retries++
        }
        Assert.Equal(5, retries)
        Assert.DoesNotContain(rig.Events.Read(nil, 100), record -> record.Type == "assistant.turn_retry")
    }

    @Theory
    @InlineData(400, "chat")
    @InlineData(181, "chat")
    @InlineData(61, "responses")
    public async func OverCapServerDelayReturnsRawApiError(seconds int32, wire string) Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let clock = RetryClock(rig.Clock)
        let driver = TurnLoopDriver(rig.Events, rig.Cancellation, clock)
        let error = ApiError(429, "retry-after", seconds.ToString(CultureInfo.InvariantCulture))
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(error)})
        let work = Work(model)
        let config = TurnLoopConfig.ForTurn(work.Config, "fixture", "{}", wire, Array.Empty[string]())
        let failure = Assert.IsType[RunResult.Failed](await driver.RunAsync(work with { Config = config }, run)
            .WaitAsync(TimeSpan.FromSeconds(10)))
        Assert.Same(error, Assert.IsType[FailedRun.RawApiFailure](failure.Failure).LastAttempt)
        Assert.Equal("provider failed", failure.Message)
        Assert.Single(model.Calls)
        Assert.False(clock.Armed.Reader.TryRead(out _))
    }

    @Fact
    public async func Transient401WithoutRefreshMakesOnlyTwoOneSecondRetries() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let clock = RetryClock(rig.Clock)
        let driver = TurnLoopDriver(rig.Events, rig.Cancellation, clock)
        let error = ApiError(401)
        let model = ScriptedModelClient(rig.Clock, Enumerable.Repeat(ModelScript(error), 3))
        let pending = driver.RunAsync(Work(model), run)
        for i in 0 ... 2 {
            let delay = await clock.NextDelayAsync()
            Assert.Equal(TimeSpan.FromSeconds(1), delay)
            rig.Clock.Advance(delay)
        }
        let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TimeSpan.FromSeconds(10)))
        Assert.IsType[FailedRun.RawApiFailure](failed.Failure)
        Assert.Equal(3, model.Calls.Length)
        Assert.False(clock.Armed.Reader.TryRead(out _))
    }

    @Fact
    public async func ChangingRecoveriesShareOneExtraRetry() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let changed = ApiError(400, processorDelay: 0.0, changed: true)
        let refresh = ApiError(401, refreshed: true)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(changed), ModelScript(refresh)})
        let work = Work(model)
        let failed = Assert.IsType[RunResult.Failed](await rig.Driver.RunAsync(work with {
            Config = work.Config with { MaxRetries = 0U }
        }, run))
        let exhausted = Assert.IsType[FailedRun.RetriesExhausted](failed.Failure)
        Assert.Same(refresh, exhausted.LastAttempt)
        Assert.Equal(1U, exhausted.RetryCount)
        Assert.Equal(TimeSpan.Zero, exhausted.TotalWait)
        Assert.Equal(2, model.Calls.Length)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func CancellingLongBackoffReportsOnlyElapsedWaitAndNeverDispatchesAgain(delayedResumption bool) Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let waited = TimeSpan.FromMilliseconds(35)
        let beforeTimerReturns Action? = if delayedResumption { () -> {
            rig.Clock.Advance(waited)
            run.CancelAsync().WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult()
            // Task.Delay cannot resume the turn until CreateTimer returns.
            rig.Clock.Advance(TimeSpan.FromSeconds(5))
        } } else { nil }
        let clock = RetryClock(rig.Clock, beforeTimerReturns)
        let driver = TurnLoopDriver(rig.Events, rig.Cancellation, clock)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(ApiError(429, "retry-after", "21"))})
        let work = Work(model)
        let config = work.Config with { RateLimitRetryPolicy = work.Config.RateLimitRetryPolicy with { MaxRetryAfterSeconds = 21.0 } }
        let pending = driver.RunAsync(work with { Config = config }, run)
        Assert.Equal(TimeSpan.FromSeconds(21), await clock.NextDelayAsync())
        if !delayedResumption {
            rig.Clock.Advance(waited)
            run.RequestCancellation()
        }
        let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TimeSpan.FromSeconds(10)))
        Assert.Equal("user_abort", failed.Outcome.TerminalReason)
        Assert.Equal("Error: Request was aborted.", failed.Message)
        Assert.Equal(waited, Assert.IsType[FailedRun.AbortedRun](failed.Failure).TotalWait)
        Assert.Single(model.Calls)
    }

    @Theory
    @InlineData(500, "false", false, false, false)
    @InlineData(418, nil, true, false, true)
    @InlineData(408, nil, false, false, true)
    @InlineData(408, nil, false, true, false)
    public func FinalStatusRetryShrinksUnlessVetoedOrKnownUploadTimeout(status int32, header string?,
                                                                      extra bool, upload bool, shrink bool) {
        let config = ScriptedModelClient.Config() with {
            ErrorCodesToRetry = if extra { ImmutableArray.Create(RetryStatusRange(418, 418)) } else { ImmutableArray[RetryStatusRange].Empty }
        }
        let api = ApiError(status, "x-should-retry", header, upload: upload)
        let plan = ApiRetryPolicy.Plan(config, TurnRetryBudget(config.MaxRetries - 1U), api, ManualTimeProvider())
        if header == "false" { Assert.Null(plan) }
        else {
            Assert.NotNull(plan)
            Assert.Equal(shrink, plan.Value.ShrinkHistoricalBinaries)
        }
    }

    @Theory
    @InlineData("cyber_policy", false)
    @InlineData("content_policy_violation", false)
    @InlineData("invalid_prompt", false)
    @InlineData("content_filter", false)
    @InlineData("overloaded_error", true)
    public func SuccessfulResponseStreamErrorsUseStatuslessPolicy(code string, canRetry bool) {
        let payload = JsonElement.Parse("{\"error\":{\"code\":\"$code\"},\"status\":400}")
        let api = AttemptOutcome.ApiError("api_error", payload, nil, nil, false, false, false, nil, "provider failed",
            responseStatus: 200)
        let plan = ApiRetryPolicy.Plan(ScriptedModelClient.Config(), TurnRetryBudget(), api, ManualTimeProvider())
        Assert.Equal(canRetry, plan.HasValue)
    }

    private func ApiError(status int32, name string = "", value string? = nil, processorDelay float64? = nil,
                          changed bool = false, refreshed bool = false, upload bool = false) AttemptOutcome.ApiError {
        let headers = Dictionary[string, []string](StringComparer.OrdinalIgnoreCase)
        if value != nil { headers.Add(name, []string{value}) }
        let wire = WireError(status, headers, nil)
        return AttemptOutcome.ApiError("api_error", JsonElement.Parse("{}"), processorDelay,
            if changed { "image_error" } else { nil }, refreshed, changed, false, nil, "provider failed",
            wire: wire, responseStatus: status, recognizedUploadTimeout: upload)
    }

    private sealed class RetryClock(inner ManualTimeProvider, beforeTimerReturns Action? = nil) : TimeProvider {
        internal let Armed Channel[TimeSpan] = Channel.CreateUnbounded[TimeSpan]()

        internal func NextDelayAsync() Task[TimeSpan] -> Armed.Reader.ReadAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(10))
        public override func GetUtcNow() DateTimeOffset -> inner.GetUtcNow()
        public override func GetTimestamp() int64 -> inner.GetTimestamp()
        public override prop TimestampFrequency int64 -> inner.TimestampFrequency

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = inner.CreateTimer(callback, state, dueTime, period)
            beforeTimerReturns?.Invoke()
            let _ = Armed.Writer.TryWrite(dueTime)
            return timer
        }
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
                AssertPairs(rig.Events, Enumerable.Range(7, 101).Select(n -> n.ToString(CultureInfo.InvariantCulture)).ToArray(),
                    terminalError: true)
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

    private func AssertPairs(events SessionEventCore, ids []string, prepared bool = false, terminal bool = false,
                             terminalError bool = false) {
        let records = events.Read(nil, 1000)
        let offset = if prepared { 1 } else { 0 }
        let turnRecords = ids.Length * 2 + offset
        let afterError = turnRecords + (if terminalError { 1 } else { 0 })
        Assert.Equal(afterError + (if terminal { 1 } else { 0 }), records.Length)
        if prepared { Assert.Equal("system.message", records[0].Type) }
        for i in Enumerable.Range(0, ids.Length) {
            let start = records[2 * i + offset]
            let end = records[2 * i + offset + 1]
            Assert.Equal("assistant.turn_start", start.Type)
            Assert.Equal("assistant.turn_end", end.Type)
            Assert.Equal(ids[i], start.Snapshot().Data.GetProperty("turnId").GetString())
            Assert.Equal(ids[i], end.Snapshot().Data.GetProperty("turnId").GetString())
        }
        if terminalError { Assert.Equal("session.error", records[turnRecords].Type) }
        if terminal { Assert.Equal("session.shutdown", records[afterError].Type) }
    }

    private func Work(model ScriptedModelClient) TurnRunWork ->
        TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState())

    private func EmptyKnobs(clock TimeProvider) EnvironmentKnobRegistry ->
        EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]()), clock)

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
