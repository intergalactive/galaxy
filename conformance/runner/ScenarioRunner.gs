package Galaxy.Conformance

import Galaxy.Base.Processes
import Galaxy.Conformance.Patterns
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Linq
import System.Runtime.ExceptionServices
import System.Text
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Tasks

public data class RuntimeLaunchOptions(Path string, RecordingsDirectory string, GoldensDirectory string)

public class ScenarioRunner {
    private let sdk string
    private let clock TimeProvider
    private let peer PeerLaunchOptions?
    private let stepTimeout TimeSpan?
    private let runtime RuntimeLaunchOptions?

    public init(sdk string) {
        this.sdk = sdk
        this.clock = TimeProvider.System
    }

    public init(sdk string, clock TimeProvider, peer PeerLaunchOptions? = nil, stepTimeout TimeSpan? = nil,
                runtime RuntimeLaunchOptions? = nil) {
        this.sdk = sdk
        this.clock = clock
        this.peer = peer
        if let timeout = stepTimeout {
            ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(timeout, TimeSpan.Zero)
        }
        this.stepTimeout = stepTimeout
        this.runtime = runtime
    }

    public func RunAsync(scenario JsonElement, driver IDriver, dataDirectory string,
                        token CancellationToken = default(CancellationToken)) Task[ScenarioResult] {
        let start = clock.GetTimestamp()
        if PeerRunSession.ScenarioRequiresPeer(scenario) {
            let reason = if peer == nil { "wire scenario requires a peer executable (--peer)" }
                         else { "wire scenario requires a contained driver (RunDriverAsync)" }
            return Task.FromResult(ScenarioResult(SuiteJson.Text(scenario, "id"), SuiteJson.Text(scenario, "title"),
                clock.GetElapsedTime(start), reason, nil))
        }
        return RunExecutionAsync(scenario, driver, dataDirectory, start, token, nil)
    }

    private func RunExecutionAsync(scenario JsonElement, driver IDriver, dataDirectory string, start int64,
                                   token CancellationToken, peerSession PeerRunSession?) Task[ScenarioResult] {
        let launch = if SuiteJson.Text(scenario, "tier") == "runtime" { runtime } else { nil }
        let execution = Execution(sdk, clock, driver, dataDirectory, stepTimeout, peerSession, launch)
        return ScenarioResultAsync(execution.RunAsync(scenario, token), execution, scenario, start, token)
    }

    private async func ScenarioResultAsync(run Task, execution Execution, scenario JsonElement, start int64,
                                          token CancellationToken) Task[ScenarioResult] {
        var error string? = nil
        var infrastructure ScenarioError? = nil
        try {
            await run
        } catch (OperationCanceledException) {
            let reason = if token.IsCancellationRequested { "run cancelled" } else { "driver operation timed out" }
            if token.IsCancellationRequested {
                infrastructure = ScenarioError("runCancelled", "${execution.Current}: $reason")
            } else {
                error = "${SuiteJson.Text(scenario, "id")}: ${execution.Current}: $reason"
            }
        } catch (e TimeoutException) {
            error = "${SuiteJson.Text(scenario, "id")}: ${execution.Current}: ${e.Message}"
        } catch (e IOException) {
            if e is EndOfStreamException {
                error = "${execution.Current}: ${e.Message}"
            } else {
                infrastructure = ScenarioError("driverError", "${execution.Current}: ${e.Message}")
            }
        } catch (e Exception) {
            error = "${execution.Current}: ${e.Message}"
        }
        return ScenarioResult(SuiteJson.Text(scenario, "id"), SuiteJson.Text(scenario, "title"),
                              clock.GetElapsedTime(start), error, nil, infrastructure, execution.RuntimeEvents)
    }

    public async func RunDriverAsync(path string, supervisor ContainmentLaunch, scenario JsonElement, dataDirectory string,
                                    token CancellationToken = default(CancellationToken)) Task[ScenarioResult] {
        let retained = RetainedDrivers()
        return await RunAndReleaseAsync(RunDriverAsync(path, supervisor, scenario, dataDirectory, retained, token), retained)
    }

    private async func RunAndReleaseAsync(run Task[ScenarioResult], retained RetainedDrivers) Task[ScenarioResult] {
        try {
            return await run
        } finally {
            await retained.FinishAsync()
        }
    }

    internal func RunDriverAsync(path string, supervisor ContainmentLaunch, scenario JsonElement,
                                 dataDirectory string, retained RetainedDrivers, token CancellationToken) Task[ScenarioResult] {
        let start = clock.GetTimestamp()
        if peer == nil && PeerRunSession.ScenarioRequiresPeer(scenario) {
            return Task.FromResult(ScenarioResult(SuiteJson.Text(scenario, "id"), SuiteJson.Text(scenario, "title"),
                clock.GetElapsedTime(start), "wire scenario requires a peer executable (--peer)", nil))
        }
        if let options = peer {
            if SuiteJson.Text(scenario, "tier") == "wire" {
                return StartPeerDriverAsync(path, supervisor, scenario, dataDirectory, start, retained, token, options)
            }
        }
        return StartDriverAsync(path, supervisor, scenario, dataDirectory, start, retained, token, nil)
    }

    private async func StartPeerDriverAsync(path string, supervisor ContainmentLaunch, scenario JsonElement,
                                            dataDirectory string, start int64, retained RetainedDrivers, token CancellationToken,
                                            options PeerLaunchOptions) Task[ScenarioResult] {
        using let session = PeerRunSession(options, scenario, dataDirectory)
        return await StartDriverAsync(path, supervisor, scenario, dataDirectory, start, retained, token, session)
    }

    private async func StartDriverAsync(path string, supervisor ContainmentLaunch, scenario JsonElement,
                                        dataDirectory string, start int64, retained RetainedDrivers, token CancellationToken,
                                        session PeerRunSession?) Task[ScenarioResult] {
        let beforeTerminate Func[ProcessContainment, Task]? = if session != nil {
            child -> AwaitPeerCompletionAsync(start, token, child.HasLiveOrUnresolvedMembersAsync)
        } else { nil }
        let child = await DriverProcess.StartWithGraceAsync(path, supervisor, clock, token, beforeTerminate)
        return await RunDriverAsync(child, scenario, dataDirectory, start, retained, token, session)
    }

    private func PeerDeadline(start int64) int64 -> start + clock.TimestampFrequency * Execution.BudgetSeconds

    internal func AwaitPeerCompletionAsync(start int64, token CancellationToken,
                                          hasLiveProcesses Func[CancellationToken, Task[bool]]) Task {
        let cutoff = PeerDeadline(start)
        let remaining = clock.GetElapsedTime(clock.GetTimestamp(), cutoff)
        if remaining <= TimeSpan.Zero {
            return Task.CompletedTask
        }
        // The timer is owned by its CTS; no callback can cancel a disposed linked source.
        let deadline = CancellationTokenSource(TimeSpan.FromMilliseconds(Math.Ceiling(remaining.TotalMilliseconds)), clock)
        var linked CancellationTokenSource? = nil
        var snapshots PeriodicTimer
        try {
            linked = CancellationTokenSource.CreateLinkedTokenSource(deadline.Token, token)
            snapshots = PeriodicTimer(TimeSpan.FromMilliseconds(25), clock)
        } catch (Exception) {
            linked?.Dispose()
            deadline.Dispose()
            rethrow
        }
        return FinishPeerGraceAsync(PollPeerTreeAsync(hasLiveProcesses, cutoff, linked.Token, snapshots), deadline, linked, snapshots)
    }

    private async func FinishPeerGraceAsync(poll Task, deadline CancellationTokenSource, linked CancellationTokenSource,
                                            snapshots PeriodicTimer) Task {
        using let disposeDeadline = deadline
        using let disposeLinked = linked
        using let disposeSnapshots = snapshots
        await poll.ConfigureAwait(false)
    }

    private async func PollPeerTreeAsync(hasLiveProcesses Func[CancellationToken, Task[bool]], cutoff int64,
                                         token CancellationToken, snapshots PeriodicTimer) Task {
        while !token.IsCancellationRequested && clock.GetTimestamp() < cutoff {
            // Each peer publishes its verdict before exiting. Ignore unlaunched
            // incarnations here: the remaining steps may never have started them.
            let live = await hasLiveProcesses(token).ConfigureAwait(false)
            if clock.GetTimestamp() >= cutoff || !live {
                return
            }
            if !await snapshots.WaitForNextTickAsync(token).ConfigureAwait(false) {
                return
            }
        }
    }

    internal async func RunDriverAsync(child DriverProcess, scenario JsonElement, dataDirectory string, start int64,
                                       retained RetainedDrivers, token CancellationToken,
                                       peerSession PeerRunSession? = nil) Task[ScenarioResult] {
        try {
            peerSession?.StartVerdictObservation(clock, PeerDeadline(start))
            return await RunAndVerifyAsync(child, scenario, dataDirectory, start, retained, token, peerSession)
        } finally {
            peerSession?.StopVerdictObservation()
        }
    }

    private async func RunAndVerifyAsync(child DriverProcess, scenario JsonElement, dataDirectory string, start int64,
                                        retained RetainedDrivers, token CancellationToken,
                                        peerSession PeerRunSession?) Task[ScenarioResult] {
        let id = SuiteJson.Text(scenario, "id")
        let title = SuiteJson.Text(scenario, "title")
        let result = await ContainedResultAsync(RunContainedAsync(scenario, child, dataDirectory, start, token, peerSession), id, title)
        let stateFailure = SignalPeerEnd(peerSession)
        let cleanup = await child.FinishCleanupAsync(retained)
        let error = if let failed = cleanup {
            ScenarioError(failed.Kind, DriverProcess.Combine(failed.Message, result.Error?.Message)!!)
        } else { result.Error }
        var failure = result.Failure
        if let session = peerSession {
            let peerFailure = DriverProcess.Combine(stateFailure, session.Verify(error != nil || failure != nil))
            if let detail = peerFailure {
                if error == nil {
                    failure = DriverProcess.Combine(failure, detail)
                }
            }
            let combinedError = if let infrastructure = error {
                ScenarioError(infrastructure.Kind, DriverProcess.Combine(infrastructure.Message, peerFailure)!!)
            } else { nil }
            return ScenarioResult(result.Id, result.Title, clock.GetElapsedTime(start), failure, result.Skip, combinedError)
        }
        return ScenarioResult(result.Id, result.Title, clock.GetElapsedTime(start), failure, result.Skip, error, result.RuntimeEvents)
    }

    private func SignalPeerEnd(session PeerRunSession?) string? {
        try {
            session?.SignalEndOfScenario()
            return nil
        } catch (IOException) {
            return "could not record the end of peer outcomes"
        } catch (UnauthorizedAccessException) {
            return "could not record the end of peer outcomes"
        }
    }

    private async func RunContainedAsync(scenario JsonElement, child DriverProcess, dataDirectory string,
                                        start int64, token CancellationToken, peerSession PeerRunSession?) Task[ScenarioResult] {
        return await RunExecutionAsync(scenario, child, dataDirectory, start, token, peerSession)
    }

    private async func ContainedResultAsync(run Task[ScenarioResult], id string, title string) Task[ScenarioResult] {
        try {
            return await run
        } catch (e Exception) {
            return ScenarioResult(id, title, TimeSpan.Zero, nil, nil, ScenarioError("driverError", e.Message))
        }
    }
}

internal class Execution {
    shared {
        internal const BudgetSeconds int32 = 300
        internal func Budget() TimeSpan -> TimeSpan.FromSeconds(BudgetSeconds)

        internal func MessageExcerpt(message string, offset int32) string {
            var start = Math.Max(0, offset - 16)
            var end = offset + Math.Min(message.Length - offset, 80)
            // Widen rather than split a surrogate pair at either edge of the window.
            if start > 0 && char.IsSurrogatePair(message, start - 1) { start-- }
            if end > 0 && end < message.Length && char.IsSurrogatePair(message, end - 1) { end++ }
            return (start == 0 ? "" : "…") + "\"${EscapeExcerpt(message, start, end)}\"" + (end == message.Length ? "" : "…")
        }

        // JsonEncodedText rejects or replaces lone surrogates, which would hide the mismatch, so escape them as code units.
        private func EscapeExcerpt(message string, start int32, end int32) string {
            let escaped = StringBuilder()
            var run = start
            var i = start
            while i < end {
                if char.IsSurrogatePair(message, i) {
                    i += 2
                } else if char.IsSurrogate(message[i]) {
                    let _ = escaped.Append(JsonEncodedText.Encode(message.Substring(run, i - run)).ToString())
                    let _ = escaped.Append("\\u").Append(int32(message[i]).ToString("X4", CultureInfo.InvariantCulture))
                    i++
                    run = i
                } else {
                    i++
                }
            }
            return escaped.Append(JsonEncodedText.Encode(message.Substring(run, end - run)).ToString()).ToString()
        }
    }
    private let sdk string
    private let clock TimeProvider
    private let driver IDriver
    private let dataDirectory string
    private let peerSession PeerRunSession?
    private let stepTimeout TimeSpan?
    private let runtime RuntimeLaunchOptions?
    private let events List[JsonElement] = List[JsonElement]()
    private var eventTypes List[string]? = nil
    private var eventWindow EventWindow? = nil
    internal prop RuntimeEvents IReadOnlyList[JsonElement]? -> if eventWindow != nil { events } else { nil }
    private let matcher PatternMatcher = PatternMatcher()
    private let pending Dictionary[string, (JsonElement, int64)] = Dictionary[string, (JsonElement, int64)](StringComparer.Ordinal)
    private let outcomes Dictionary[string, JsonElement] = Dictionary[string, JsonElement](StringComparer.Ordinal)
    private let replayCalls Dictionary[string, (string, string)] = Dictionary[string, (string, string)](StringComparer.Ordinal)
    private let replayDecided HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let notifications Queue[(JsonElement, int64)] = Queue[(JsonElement, int64)]()
    internal var Current string = "driver"
    private var replayFinishId string? = nil
    private var replayReport JsonElement? = nil
    private var replayFinishAttempted bool
    private var replayFinishFailure InvalidDataException? = nil

    internal init(sdk string, clock TimeProvider, driver IDriver, dataDirectory string,
                  stepTimeout TimeSpan?, peerSession PeerRunSession? = nil, runtime RuntimeLaunchOptions? = nil) {
        this.sdk = sdk
        this.clock = clock
        this.driver = driver
        this.dataDirectory = dataDirectory
        this.peerSession = peerSession
        this.stepTimeout = stepTimeout
        this.runtime = runtime
    }

    private func OperationBudget() TimeSpan -> stepTimeout ?? Budget()

    private sealed class EventWindow {
        internal let End string
        internal let AfterStep string
        internal let SessionFrom string
        internal let Filename string
        internal var Remaining int32 = 1
        internal var Session string? = nil
        internal let Recipients HashSet[string] = HashSet[string](StringComparer.Ordinal)

        internal init(config JsonElement, names HashSet[string]) {
            End = SuiteJson.Text(config, "through")
            AfterStep = SuiteJson.Text(config, "afterStep")
            SessionFrom = SuiteJson.Text(config, "sessionFrom")
            Filename = SuiteJson.Text(config, "file")
            if !names.Contains(AfterStep) || !names.Contains(SessionFrom) {
                throw InvalidDataException("eventGolden.afterStep and eventGolden.sessionFrom must name scenario steps")
            }
            if config.TryGetProperty("occurrence", out let value) {
                if !ExactJsonNumber.TryGetNonNegativeInt32(value, out let count) || count == 0 {
                    throw InvalidDataException("eventGolden.occurrence must be a positive integer")
                }
                Remaining = count
            }
        }

        internal func CheckRouting() {
            let expected = Session ?? throw InvalidDataException("eventGolden.sessionFrom '$SessionFrom' did not return a sessionId")
            for recipient in Recipients {
                if recipient != expected {
                    throw InvalidDataException("expected event for session '$expected', got '$recipient'")
                }
            }
        }
    }

    internal async func RunAsync(scenario JsonElement, cancellation CancellationToken) Task {
        cancellation.ThrowIfCancellationRequested()
        let hasTypes = scenario.TryGetProperty("golden", out let golden)
        let steps = scenario.GetProperty("steps")
        let names = HashSet[string](StringComparer.Ordinal)
        for step in steps.EnumerateArray() {
            if step.TryGetProperty("id", out let field) && !names.Add(field.GetString()!!) {
                throw InvalidDataException("duplicate step id")
            }
        }
        if scenario.TryGetProperty("eventGolden", out let config) { eventWindow = EventWindow(config, names) }
        if hasTypes { eventTypes = List[string]() }
        // A runtime-tier replay scenario ends its test with replay.finish before the last client stop.
        let finishBefore = if runtime != nil && scenario.TryGetProperty("recording", out _) { FinishPoint(steps) } else { -1 }
        if finishBefore >= 0 {
            var finishId = "#replay.finish"
            while !names.Add(finishId) { finishId = "#" + finishId }
            replayFinishId = finishId
        }
        let failure = await ObserveFailureAsync(RunStepsAsync(scenario, steps, names, finishBefore, cancellation))
        if failure != nil {
            if replayFinishId != nil && !replayFinishAttempted && !cancellation.IsCancellationRequested {
                await FinishAfterFailureAsync(scenario, cancellation)
            }
            failure.Throw()
        }
        await ShutdownAsync(cancellation)
        if let window = eventWindow {
            Current = "event golden"
            window.CheckRouting()
            let launch = runtime ?? throw InvalidOperationException("Runtime launch options are required for an event golden.")
            EventOrderGolden.MatchesFile(Path.Combine(launch.GoldensDirectory, window.Filename), events, runtime: true)
        }
        if let observed = eventTypes {
            Current = "event golden"
            let expected = golden.EnumerateArray().Select(value -> value.GetString()!!).ToArray()
            if !expected.SequenceEqual(observed, StringComparer.Ordinal) {
                throw InvalidDataException("Event-order mismatch: expected [${string.Join(", ", expected)}], got [${string.Join(", ", observed)}]")
            }
        }
        if let id = replayFinishId { CheckReplayReport(id) }
    }

    private async func RunStepsAsync(scenario JsonElement, steps JsonElement, names HashSet[string], finishBefore int32,
                                     cancellation CancellationToken) Task {
        for i in 0 ... steps.GetArrayLength() {
            if i == finishBefore {
                await AwaitReplayDecisionsAsync(cancellation)
                await FinishReplayAsync(scenario, cancellation)
            }
            let step = steps[i]
            let op = SuiteJson.Text(step, "op")
            var id = "#${i + 1}"
            if step.TryGetProperty("id", out let field) {
                id = field.GetString()!!
            } else {
                while !names.Add(id) {
                    id = "#" + id
                }
            }
            await StepAsync(scenario, step, id, op, cancellation)
            if let window = eventWindow {
                if id == window.AfterStep && window.Remaining > 0 {
                    Current = "event golden after '$id'"
                    await WithDeadlineAsync(OperationBudget(), cancellation, token -> ReadGoldenWindowAsync(window, token))
                }
            }
        }
        if finishBefore == steps.GetArrayLength() {
            await AwaitReplayDecisionsAsync(cancellation)
            await FinishReplayAsync(scenario, cancellation)
        }
        await SettlePendingAsync(cancellation)
    }

    private func AwaitReplayDecisionsAsync(cancellation CancellationToken) Task ->
        WithDeadlineAsync(OperationBudget(), cancellation, WaitForReplayDecisionsAsync)

    private async func WaitForReplayDecisionsAsync(token CancellationToken) Task {
        for id in replayCalls.Keys {
            if !pending.ContainsKey(id) { continue }
            Current = "$id (replay decision)"
            while !replayDecided.Contains(id) && !outcomes.ContainsKey(id) {
                if !await ReceiveAsync(token) {
                    token.ThrowIfCancellationRequested()
                    throw EndOfStreamException("EOF waiting for replay decision for '$id'")
                }
            }
        }
    }

    private async func SettlePendingAsync(cancellation CancellationToken) Task {
        // An unawaited operation still has to meet its own expectation.
        let unfinished = List[string](pending.Keys)
        for i in 0 ... unfinished.Count {
            let id = unfinished[i]
            let (step, _) = pending[id]
            Current = "$id (${SuiteJson.Text(step, "op")})"
            await FinishWithBudgetAsync(id, step, cancellation)
        }
    }

    private func FinishPoint(steps JsonElement) int32 {
        var point = steps.GetArrayLength()
        for i in 0 ... steps.GetArrayLength() {
            if SuiteJson.Text(steps[i], "op") is "client.stop" or "client.forceStop" { point = i }
        }
        return point
    }

    private async func FinishReplayAsync(scenario JsonElement, cancellation CancellationToken) Task {
        replayFinishAttempted = true
        let id = replayFinishId!!
        let step = SuiteJson.Parse("{\"op\":\"rpc\",\"args\":{\"method\":\"replay.finish\",\"params\":{}}}")
        let failure = await ObserveFailureAsync(StepAsync(scenario, step, id, "rpc", cancellation))
        if failure?.SourceException is InvalidDataException invalid {
            // Invalid driver outcomes can fail before the pending step is removed.
            let _ = pending.Remove(id)
            replayFinishFailure = invalid
        } else {
            failure?.Throw()
        }
    }

    private async func FinishAfterFailureAsync(scenario JsonElement, cancellation CancellationToken) Task {
        let failedStep = Current
        // Even a broken driver must not replace the original scenario failure.
        let _ = await ObserveFailureAsync(FinishReplayAsync(scenario, cancellation))
        Current = failedStep
    }

    private async func ObserveFailureAsync(run Task) Task[ExceptionDispatchInfo?] {
        try {
            await run
            return nil
        } catch (e Exception) {
            return ExceptionDispatchInfo.Capture(e)
        }
    }

    // The runtime tier requires every recorded reply position to be used and no call to miss (16 §12.5.2).
    private func CheckReplayReport(id string) {
        Current = "$id (replay report)"
        if let failure = replayFinishFailure { throw InvalidDataException(failure.Message, failure) }
        let report = replayReport ?? throw InvalidDataException("replay.finish returned no report")
        let misses = report.GetProperty("misses").GetArrayLength()
        let unused = report.GetProperty("unused").GetInt64()
        if misses != 0 || unused != 0 {
            throw InvalidDataException("replay.finish reported $misses missed model calls and $unused unused recorded replies")
        }
    }

    private async func ReadGoldenWindowAsync(window EventWindow, token CancellationToken) Task {
        while window.Remaining > 0 {
            if !await ReceiveAsync(token) {
                token.ThrowIfCancellationRequested()
                throw EndOfStreamException("EOF waiting for event '${window.End}' (${window.Remaining} remaining)")
            }
        }
    }

    private async func StepAsync(scenario JsonElement, step JsonElement, id string, op string, cancellation CancellationToken) Task {
        Current = "$id ($op)"
        if op == "observe" {
            await ObserveAsync(step.GetProperty("args"), cancellation)
        } else if op == "await" {
            await FinishWithBudgetAsync(SuiteJson.Text(step.GetProperty("args"), "step"), step, cancellation)
        } else {
            await SendWithBudgetAsync(scenario, step, id, op, cancellation)
        }
    }

    private func SendWithBudgetAsync(scenario JsonElement, step JsonElement, id string, op string, cancellation CancellationToken) Task {
        if op == "cancel" && !pending.ContainsKey(SuiteJson.Text(step.GetProperty("args"), "step")) {
            throw InvalidDataException("cancel requires a pending step")
        }
        let command = Command(scenario, step, op, id)
        let started = clock.GetTimestamp()
        return WithDeadlineAsync(OperationBudget(), cancellation,
                                 token -> SendStepAsync(command, step, id, started, token, cancellation))
    }

    private async func SendStepAsync(command JsonElement, step JsonElement, id string, started int64,
                                    token CancellationToken, cancellation CancellationToken) Task {
        let write = driver.SendAsync(command, token, out let sendPoint)
        pending.Add(id, (step, sendPoint))
        await write
        if !step.TryGetProperty("async", out let start) || !start.GetBoolean() {
            await FinishAsync(id, step, started, token, cancellation)
        }
    }

    private func FinishWithBudgetAsync(id string, step JsonElement, cancellation CancellationToken) Task {
        let started = clock.GetTimestamp()
        return WithDeadlineAsync(OperationBudget(), cancellation, token -> FinishAsync(id, step, started, token, cancellation))
    }

    private func WithDeadlineAsync(duration TimeSpan, cancellation CancellationToken,
                                   operation Func[CancellationToken, Task]) Task {
        let budget = if duration == TimeSpan.Zero { CancellationTokenSource() } else { CancellationTokenSource(duration, clock) }
        let linked = CancellationTokenSource.CreateLinkedTokenSource(budget.Token, cancellation)
        return AwaitDeadlineAsync(operation(linked.Token), budget, linked)
    }

    private async func AwaitDeadlineAsync(operation Task, budget CancellationTokenSource, linked CancellationTokenSource) Task {
        using let deadline = budget
        using let linkedDeadline = linked
        await operation
    }

    private func ShutdownAsync(cancellation CancellationToken) Task {
        Current = "driver shutdown"
        peerSession?.SignalEndOfScenario()
        driver.CloseInput()
        if driver is DriverProcess {
            return ReadUntilEofAsync(cancellation)
        }
        let drain = CancellationTokenSource(TimeSpan.FromSeconds(5), clock)
        let linkedDrain = CancellationTokenSource.CreateLinkedTokenSource(drain.Token, cancellation)
        return CheckShutdownAsync(ReadUntilEofAsync(linkedDrain.Token), drain, linkedDrain, cancellation)
    }

    private async func CheckShutdownAsync(drainOutput Task, drain CancellationTokenSource, linked CancellationTokenSource,
                                         cancellation CancellationToken) Task {
        using let deadline = drain
        using let linkedDeadline = linked
        try {
            await drainOutput
        } catch (OperationCanceledException) {
            if drain.IsCancellationRequested && !cancellation.IsCancellationRequested {
                throw TimeoutException("driver shutdown timed out; output is incomplete")
            }
            rethrow
        }
    }

    private async func ReadUntilEofAsync(token CancellationToken) Task {
        while await ReceiveAsync(token) { }
    }

    private func Command(scenario JsonElement, step JsonElement, op string, id string) JsonElement {
        let args = Dictionary[string, JsonElement](StringComparer.Ordinal)
        if op == "client.new" && scenario.TryGetProperty("client", out let client) {
            for item in client.EnumerateObject() {
                args[item.Name] = item.Value
            }
        }
        if step.TryGetProperty("args", out let supplied) {
            for item in supplied.EnumerateObject() {
                args[item.Name] = item.Value
            }
            if replayFinishId != nil && op == "rpc" && step.TryGetProperty("async", out let deferred) && deferred.GetBoolean() {
                TrackReplayCall(args, id)
            }
        }
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream, JsonWriterOptions{MaxDepth: 1100})
        writer.WriteStartObject()
        writer.WriteString("id", id)
        writer.WriteString("op", op)
        writer.WriteBoolean("async", step.TryGetProperty("async", out let start) && start.GetBoolean())
        writer.WriteStartObject("args")
        let runtimeClient = op == "client.new" && runtime != nil
        if op == "wire.open" || op == "runtime.open" {
            writer.WriteString("dataDirectory", dataDirectory)
        }
        if op == "client.new" && !args.ContainsKey("dataDirectory") {
            let external = args.TryGetValue("connection", out let conn) && conn.ValueKind == JsonValueKind.Object &&
                           conn.TryGetProperty("kind", out let kind) && kind.ValueKind == JsonValueKind.String &&
                           (kind.GetString() == "uri" || kind.GetString() == "parent-process")
            if !external {
                writer.WriteString("dataDirectory", dataDirectory)
            }
        }
        for key, value in args {
            if (op == "client.new" && key == "connection" && peerSession != nil) ||
               (runtimeClient && (key == "connection" || key == "testing" || key == "runtimeEvents")) {
                continue
            }
            writer.WritePropertyName(key)
            value.WriteTo(writer)
        }
        if op == "client.new" {
            if let session = peerSession {
                let _ = args.TryGetValue("connection", out let existing)
                WriteWireConnection(writer, existing, session)
            } else if let launch = runtime {
                writer.WriteStartObject("connection")
                writer.WriteString("kind", "stdio")
                writer.WriteString("path", launch.Path)
                writer.WriteStartArray("args")
                writer.WriteStringValue("--offline")
                writer.WriteEndArray()
                writer.WriteEndObject()
                if scenario.TryGetProperty("recording", out let recording) {
                    writer.WriteStartObject("testing")
                    writer.WriteStartObject("replay")
                    writer.WriteString("file", Path.Combine(launch.RecordingsDirectory, recording.GetString()!!))
                    writer.WriteString("mode", "replay")
                    writer.WriteEndObject()
                    writer.WriteEndObject()
                }
                writer.WriteBoolean("runtimeEvents", true)
            }
        }
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return SuiteJson.Parse(System.Text.Encoding.UTF8.GetString(stream.ToArray()))
    }

    private func TrackReplayCall(args Dictionary[string, JsonElement], id string) {
        if !args.TryGetValue("method", out let method) || method.ValueKind != JsonValueKind.String ||
            method.GetString() is not ("session.send" or "session.sendMessages" or "session.sendAndWait") ||
            !args.TryGetValue("params", out let parameters) || parameters.ValueKind != JsonValueKind.Object ||
            !parameters.TryGetProperty("sessionId", out let session) || session.ValueKind != JsonValueKind.String { return }
        var clientTurnId string
        if parameters.TryGetProperty("clientTurnId", out let supplied) {
            if supplied.ValueKind != JsonValueKind.String { return }
            clientTurnId = supplied.GetString()!!
        } else {
            clientTurnId = Guid.NewGuid().ToString("D")
            let value = JsonNode.Parse(parameters.GetRawText(), nil, JsonDocumentOptions{MaxDepth: 1100})!!.AsObject()
            value["clientTurnId"] = JsonValue.Create(clientTurnId)
            args["params"] = SuiteJson.Parse(value.ToJsonString(JsonSerializerOptions{MaxDepth: 1100}))
        }
        replayCalls.Add(id, (session.GetString()!!, clientTurnId))
    }

    private func WriteWireConnection(writer Utf8JsonWriter, existing JsonElement, session PeerRunSession) {
        writer.WritePropertyName("connection")
        if existing.ValueKind != JsonValueKind.Undefined && existing.ValueKind != JsonValueKind.Object {
            existing.WriteTo(writer)
            return
        }
        let hasConnection = existing.ValueKind == JsonValueKind.Object
        if hasConnection && existing.TryGetProperty("kind", out let discriminator) &&
           discriminator.ValueKind == JsonValueKind.String {
            let kind = discriminator.GetString()
            if kind == "uri" || kind == "parent-process" || kind == "inprocess" {
                existing.WriteTo(writer)
                return
            }
        }
        writer.WriteStartObject()
        if hasConnection {
            for field in existing.EnumerateObject() {
                if field.Name != "path" && field.Name != "args" {
                    field.WriteTo(writer)
                }
            }
        } else {
            writer.WriteString("kind", "stdio")
        }
        writer.WriteString("path", session.PeerPath)
        writer.WriteStartArray("args")
        for arg in session.PeerArgs {
            writer.WriteStringValue(arg)
        }
        if hasConnection && existing.TryGetProperty("args", out let args) {
            if args.ValueKind != JsonValueKind.Array {
                throw InvalidDataException("wire connection.args must be an array of strings")
            }
            for arg in args.EnumerateArray() {
                if arg.ValueKind != JsonValueKind.String {
                    throw InvalidDataException("wire connection.args entries must be strings")
                }
                let option = arg.GetString()!!.Split('=', 2)[0]
                switch option {
                    case "--script" or "--state-file" or "--schema-bundle" or "--results-dir" or
                         "--results-file" or "--incarnation-file" or "--timeout-ms" {
                        throw InvalidDataException("wire connection.args cannot override harness option '$option'")
                    }
                }
                arg.WriteTo(writer)
            }
        }
        writer.WriteEndArray()
        writer.WriteEndObject()
    }

    private func ObserveAsync(args JsonElement, cancellation CancellationToken) Task {
        cancellation.ThrowIfCancellationRequested()
        let requested = if args.TryGetProperty("withinMs", out let limit) { ScenarioJson.ObservationMilliseconds(limit) } else { 5000 }
        let ms = if let timeout = stepTimeout {
            int32(Math.Min(float64(requested), Math.Ceiling(timeout.TotalMilliseconds)))
        } else { requested }
        let duration = TimeSpan.FromMilliseconds(ms)
        let started = clock.GetTimestamp()
        let expected = args.GetProperty("expect")
        return WithDeadlineAsync(duration, cancellation,
                                 token -> CheckObservationsAsync(ObserveSequenceAsync(expected, ms, started, token, cancellation), ms, cancellation))
    }

    private async func CheckObservationsAsync(reads Task, ms int32, cancellation CancellationToken) Task {
        try {
            await reads
        } catch (e OperationCanceledException) {
            cancellation.ThrowIfCancellationRequested()
            throw TimeoutException("observation $observationIndex not received within $ms ms", e)
        }
    }

    private var observationIndex int32

    private async func ObserveSequenceAsync(expected JsonElement, ms int32, started int64,
                                          token CancellationToken, cancellation CancellationToken) Task {
        let checkArrival Action[int64] = timestamp -> CheckObservationArrival(started, ms, timestamp)
        for i in 0 ... expected.GetArrayLength() {
            observationIndex = i + 1
            cancellation.ThrowIfCancellationRequested()
            while notifications.Count == 0 {
                if ms == 0 {
                    throw TimeoutException("observation ${i + 1} not received within 0 ms")
                }
                if !await ReceiveAsync(token, checkArrival) {
                    token.ThrowIfCancellationRequested()
                    throw EndOfStreamException("EOF waiting for observation ${i + 1}")
                }
            }
            cancellation.ThrowIfCancellationRequested()
            let (item, timestamp) = notifications.Dequeue()
            CheckObservationArrival(started, ms, timestamp)
            matcher.Match(expected[i], item)
        }
    }

    private func CheckObservationArrival(started int64, ms int32, timestamp int64) {
        if ms > 0 && clock.GetElapsedTime(started, timestamp) >= TimeSpan.FromMilliseconds(ms) {
            throw TimeoutException("observation $observationIndex not received within $ms ms")
        }
    }

    private async func FinishAsync(id string, check JsonElement, started int64, token CancellationToken,
                                  cancellation CancellationToken) Task {
        cancellation.ThrowIfCancellationRequested()
        if !pending.TryGetValue(id, out let issued) {
            throw InvalidDataException("no pending step '$id'")
        }
        let (original, _) = issued
        let checkArrival Action[int64] = timestamp -> {
            cancellation.ThrowIfCancellationRequested()
            if clock.GetElapsedTime(started, timestamp) >= OperationBudget() {
                throw TimeoutException("driver operation timed out")
            }
        }
        while !outcomes.ContainsKey(id) {
            if !await ReceiveAsync(token, checkArrival) {
                token.ThrowIfCancellationRequested()
                throw EndOfStreamException("EOF waiting for '$id'")
            }
        }
        cancellation.ThrowIfCancellationRequested()
        let outcome = outcomes[id]
        let _ = outcomes.Remove(id)
        let _ = pending.Remove(id)
        let preferred = if SuiteJson.Text(check, "op") == "await" { Expectation(check) } else { JsonElement() }
        let expected = if preferred.ValueKind == JsonValueKind.Undefined { Expectation(original) } else { preferred }
        CheckOutcome(expected, outcome)
        if id == replayFinishId { replayReport = DriverField(outcome, "value") }
        if let window = eventWindow {
            if id == window.SessionFrom {
                window.Session = DriverText(DriverField(outcome, "value"), "sessionId")
            }
        }
    }

    private func Expectation(step JsonElement) JsonElement {
        if step.TryGetProperty("expectFor", out let overrides) && overrides.TryGetProperty(sdk, out let replacement) {
            return replacement.GetProperty("expect")
        }
        let _ = step.TryGetProperty("expect", out let expected)
        return expected
    }

    private func CheckOutcome(expected JsonElement, outcome JsonElement) {
        if expected.ValueKind == JsonValueKind.Object && expected.TryGetProperty("error", out let error) {
            let kind = SuiteJson.Text(error, "kind")
            if SuiteJson.Text(outcome, "kind") != "error" || SuiteJson.Text(outcome, "errorKind") != kind {
                throw InvalidDataException("expected error '$kind', got " + Description(outcome))
            }
            for field in []string{"code", "message", "problems"} {
                if error.TryGetProperty(field, out let value) {
                    if !outcome.TryGetProperty(field, out let received) || received.ValueKind == JsonValueKind.Null {
                        throw InvalidDataException("error lacks '$field'")
                    }
                    let text = if field == "message" && value.ValueKind == JsonValueKind.String { value.GetString() } else { nil }
                    if field == "message" && value.ValueKind == JsonValueKind.Array {
                        CheckMessageParts(value, received)
                    } else if text != nil && !text.StartsWith("$$", StringComparison.Ordinal) {
                        CheckExactMessage(text, received)
                    } else { matcher.Match(value, received) }
                }
            }
        } else {
            if SuiteJson.Text(outcome, "kind") != "result" {
                throw InvalidDataException("expected success, got " + Description(outcome))
            }
            if expected.ValueKind == JsonValueKind.Object {
                matcher.Match(expected.GetProperty("result"), outcome.GetProperty("value"))
            }
        }
    }

    private func CheckMessageParts(parts JsonElement, actual JsonElement) {
        let expected = StringBuilder()
        for part in parts.EnumerateArray() {
            if part.ValueKind == JsonValueKind.String {
                let _ = expected.Append(part.GetString())
            } else {
                let repeat = SuiteJson.Text(part, "repeat")
                if repeat.Length != 1 ||
                   !ExactJsonNumber.TryGetNonNegativeInt32(part.GetProperty("count"), out let count) ||
                   count < 1 || count > 32768 {
                    throw InvalidDataException("invalid repeated error-message part")
                }
                let _ = expected.Append(repeat[0], count)
            }
        }
        CheckExactMessage(expected.ToString(), actual)
    }

    private func CheckExactMessage(expected string, actual JsonElement) {
        let received = if actual.ValueKind == JsonValueKind.String { actual.GetString() } else { nil }
        if received == nil { throw InvalidDataException("error message is not a string") }
        if expected != received {
            var offset = 0
            let commonLength = Math.Min(expected.Length, received.Length)
            while offset < commonLength && expected[offset] == received[offset] { offset++ }
            throw InvalidDataException("error message differs at character $offset: " +
                "expected ${MessageExcerpt(expected, offset)}, received ${MessageExcerpt(received, offset)}")
        }
    }

    private func Description(outcome JsonElement) string {
        return if outcome.TryGetProperty("errorKind", out let kind) { kind.GetString()!! } else { "success" }
    }

    // Route the transport's ordered observations without searching past a mismatch.
    private async func ReceiveAsync(token CancellationToken, checkArrival Action[int64]? = nil) Task[bool] {
        if checkArrival == nil {
            token.ThrowIfCancellationRequested()
        }
        let observation = await driver.ReadAsync(token)
        let (item, timestamp, lastSent) = observation
        if item.ValueKind == JsonValueKind.Undefined {
            return false
        }
        checkArrival?.Invoke(timestamp)
        if item.ValueKind != JsonValueKind.Object {
            throw InvalidDataException("driver observation must be an object")
        }
        let kind = DriverText(item, "kind")
        switch kind {
            case "replay.decision" {
                let sessionId = DriverText(item, "sessionId")
                let clientTurnId = DriverText(item, "clientTurnId")
                for id in replayCalls.Keys {
                    let (session, turn) = replayCalls[id]
                    if session == sessionId && turn == clientTurnId && pending.TryGetValue(id, out let issued) {
                        let (_, sendPoint) = issued
                        if lastSent >= sendPoint && !outcomes.ContainsKey(id) && replayDecided.Add(id) { break }
                    }
                }
                return true
            }
            case "result" or "error" {
                let id = DriverText(item, "step")
                if kind == "result" {
                    if item.TryGetProperty("errorKind", out _) {
                        throw InvalidDataException("result cannot carry errorKind")
                    }
                    let _ = DriverField(item, "value")
                } else {
                    CheckError(item)
                }
                if !pending.TryGetValue(id, out let issued) {
                    throw InvalidDataException("unexpected or duplicate outcome")
                }
                let (_, sendPoint) = issued
                if lastSent < sendPoint || !outcomes.TryAdd(id, item) {
                    throw InvalidDataException("unexpected or duplicate outcome")
                }
                peerSession?.RecordStepOutcome(id, item)
                return true
            }
            case "event" {
                let session = DriverText(item, "session")
                let event = DriverField(item, "event")
                if event.ValueKind != JsonValueKind.Object {
                    throw InvalidDataException("event must be an object")
                }
                if let observed = eventTypes { observed.Add(DriverText(event, "type")) }
                if let window = eventWindow {
                    if window.Remaining > 0 {
                        events.Add(event)
                        let _ = window.Recipients.Add(session)
                        if DriverText(event, "type") == window.End { window.Remaining-- }
                    }
                }
            }
            case "callback" {
                let _ = DriverText(item, "name")
                let _ = DriverField(item, "args")
            }
            case "callback.cancelled" { let _ = DriverText(item, "name") }
            case "recovery" {
                let _ = DriverText(item, "type")
                let _ = DriverField(item, "payload")
            }
            case "lifecycle" {
                let _ = DriverText(item, "type")
                let _ = DriverText(item, "sessionId")
            }
            default { throw InvalidDataException("unknown observation kind") }
        }
        notifications.Enqueue((item, timestamp))
        return true
    }

    private func CheckError(item JsonElement) {
        let kind = DriverText(item, "errorKind")
        if kind == "other" {
            throw InvalidDataException("unmatchable errorKind 'other'")
        }
        if !ErrorKinds.IsMatchable(kind) {
            throw InvalidDataException("unknown errorKind")
        }
        let _ = DriverText(item, "message")
        if item.TryGetProperty("code", out let code) && code.ValueKind != JsonValueKind.Null &&
           !ExactJsonNumber.IsInteger(code) {
            throw InvalidDataException("code must be an integer")
        }
        if item.TryGetProperty("problems", out let problems) && problems.ValueKind != JsonValueKind.Null {
            if problems.ValueKind != JsonValueKind.Array {
                throw InvalidDataException("problems must be an array")
            }
            for problem in problems.EnumerateArray() {
                if problem.ValueKind != JsonValueKind.String {
                    throw InvalidDataException("problems must contain strings")
                }
            }
        }
    }

    private func DriverField(item JsonElement, field string) JsonElement {
        if !item.TryGetProperty(field, out let value) {
            throw InvalidDataException("driver observation lacks '$field'")
        }
        return value
    }

    private func DriverText(item JsonElement, field string) string {
        let value = DriverField(item, field)
        if value.ValueKind != JsonValueKind.String {
            throw InvalidDataException("driver field '$field' must be a string")
        }
        return value.GetString()!!
    }
}
