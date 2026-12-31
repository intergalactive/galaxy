package Galaxy.Conformance

import Galaxy.Base.Processes
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Conformance.Tests")

internal class DriverCleanup {
    internal let Unconfirmed string?
    internal let OutputError string?
    internal let InputError string?

    internal init(unconfirmed string?, outputError string?, inputError string?) {
        Unconfirmed = unconfirmed
        OutputError = outputError
        InputError = inputError
    }

    internal func ToError() ScenarioError? {
        if let detail = Unconfirmed {
            return ScenarioError("cleanupUnconfirmed", DriverProcess.Combine(detail, DriverProcess.Combine(OutputError, InputError))!!)
        }
        if let detail = OutputError {
            return ScenarioError("outputIncomplete", DriverProcess.Combine(detail, InputError)!!)
        }
        if let detail = InputError {
            return ScenarioError("driverError", detail)
        }
        return nil
    }
}

internal class RetainedDrivers {
    private let stopping CancellationTokenSource = CancellationTokenSource()
    private let retries List[Task] = List[Task]()

    internal func Keep(driver DriverProcess) {
        retries.Add(driver.RetryUntilEndAsync(stopping.Token))
    }

    internal func FinishAsync() Task {
        stopping.Cancel()
        return JoinAsync(Task.WhenAll(retries))
    }

    private async func JoinAsync(retries Task) Task {
        using let stop = stopping
        await retries
    }
}

public interface IDriver {
    // The send point increases when the command write starts, not when it finishes.
    func SendAsync(step JsonElement, token CancellationToken, out sendPoint int64) Task;
    // Undefined indicates clean EOF, not a JSON null.
    // An observation already queued takes precedence over a cancelled read.
    // The third field is the most recent send point at enqueue time (zero before any send).
    func ReadAsync(token CancellationToken) Task[(JsonElement, int64, int64)];
    func CloseInput();
}

// Test-only interactive NDJSON until shared framing lands.
public class DriverProcess : IDriver, IAsyncDisposable {
    private let child ProcessContainment
    private let clock TimeProvider
    private let rootExit Task[int32?]
    private let lifetime Task[DriverCleanup]
    private let terminate Func[TimeSpan, Task]
    private let waitForExit Func[CancellationToken, Task[int32]]
    private let waitForOutput Func[Task, Task, Task[bool]]
    private let beforeTerminate Func[Task]?
    private let beforeRead Func[CancellationToken, Task]?
    private let stop CancellationTokenSource = CancellationTokenSource()
    private let pumps CancellationTokenSource = CancellationTokenSource()
    private let stdout Task[string?]
    private let stderr Task[string?]
    private let observationGate Object = Object()
    // Applying backpressure here could block stdout while the runner is writing stdin.
    private let observations Channel[(JsonElement, int64, int64)] = Channel.CreateUnbounded[(JsonElement, int64, int64)](
        UnboundedChannelOptions{SingleReader: true})
    private var sendSequence int64
    private var disposed bool

    internal init(child ProcessContainment, clock TimeProvider, terminate Func[TimeSpan, Task]? = nil,
                  waitForExit Func[CancellationToken, Task[int32]]? = nil,
                  waitForOutput Func[Task, Task, Task[bool]]? = nil, beforeTerminate Func[Task]? = nil,
                  beforeRead Func[CancellationToken, Task]? = nil, copyStderr Func[CancellationToken, Task]? = nil) {
        this.child = child
        this.clock = clock
        this.terminate = terminate ?? (grace -> child.TerminateAsync(grace))
        this.waitForExit = waitForExit ?? (token -> child.WaitForExitAsync(token))
        this.waitForOutput = waitForOutput ?? ((output, error) -> child.DrainOutputAsync(output, error, TimeSpan.FromSeconds(5), clock))
        this.beforeTerminate = beforeTerminate
        this.beforeRead = beforeRead
        rootExit = CollectRootExitAsync()
        stdout = PumpOutputAsync(pumps.Token)
        stderr = if let copy = copyStderr { FinishDiscardAsync(copy(pumps.Token), "stderr", pumps.Token) }
                 else { DiscardAsync(child.StandardError, pumps.Token, "stderr") }
        lifetime = ManageAsync()
    }

    shared {
        public async func StartAsync(path string, supervisor ContainmentLaunch, clock TimeProvider,
                                     token CancellationToken = default(CancellationToken)) Task[DriverProcess] {
            return await StartWithGraceAsync(path, supervisor, clock, token, nil).ConfigureAwait(false)
        }

        internal async func StartWithGraceAsync(path string, supervisor ContainmentLaunch, clock TimeProvider,
                                               token CancellationToken, beforeTerminate Func[ProcessContainment, Task]?) Task[DriverProcess] {
            ArgumentNullException.ThrowIfNull(clock)
            let launch = ContainmentLaunch(Path.GetFullPath(path), []string{"--conformance-protocol", "1"})
            let child = await ProcessContainment.StartAsync(launch, supervisor, token)
            let complete Func[Task]? = if let finish = beforeTerminate { () -> finish(child) } else { nil }
            return DriverProcess(child, clock, beforeTerminate: complete)
        }

        internal func Combine(first string?, second string?) string? {
            if first == nil {
                return second
            }
            if second == nil || first.EndsWith(second, StringComparison.Ordinal) {
                return first
            }
            return "$first; $second"
        }
    }

    public prop Limitation string? -> child.Limitation

    public func SendAsync(step JsonElement, token CancellationToken, out sendPoint int64) Task {
        let line = NdjsonCodec.EncodeLine(writer -> step.WriteTo(writer))
        var write Task
        lock observationGate {
            sendSequence++
            sendPoint = sendSequence
            write = WriteInputAsync(line, token)
        }
        return CheckWriteAsync(write)
    }

    private async func WriteInputAsync(line []uint8, token CancellationToken) Task {
        await child.StandardInput.WriteAsync(line.AsMemory(), token)
        await child.StandardInput.FlushAsync(token)
    }

    private async func CheckWriteAsync(write Task) Task {
        var failure Exception? = nil
        try {
            await write.ConfigureAwait(false)
        } catch (e IOException) {
            failure = e
        } catch (e ObjectDisposedException) {
            failure = e
        }
        if let e = failure {
            // Only the lifetime accesses the supervisor. Request its final
            // exit snapshot before it sends any signal to the driver.
            stop.Cancel()
            let code = await rootExit.ConfigureAwait(false)
            if let value = code {
                throw IOException("could not write driver stdin: ${e.Message}; driver exited with code $value", e)
            }
            throw IOException("could not write driver stdin: ${e.Message}", e)
        }
    }

    public func ReadAsync(token CancellationToken) Task[(JsonElement, int64, int64)] {
        if let gate = beforeRead {
            return ReadAfterGateAsync(gate(token), token)
        }
        return ReadObservationAsync(token)
    }

    private async func ReadAfterGateAsync(gate Task, token CancellationToken) Task[(JsonElement, int64, int64)] {
        await gate.ConfigureAwait(false)
        return await ReadObservationAsync(token).ConfigureAwait(false)
    }

    private func ReadObservationAsync(token CancellationToken) Task[(JsonElement, int64, int64)] {
        if observations.Reader.TryRead(out let item) {
            return Task.FromResult(item)
        }
        return AwaitObservationAsync(observations.Reader.WaitToReadAsync(token))
    }

    private async func AwaitObservationAsync(wait ValueTask[bool]) Task[(JsonElement, int64, int64)] {
        try {
            let available = await wait.ConfigureAwait(false)
            if available && observations.Reader.TryRead(out let item) {
                return item
            }
        } catch (OperationCanceledException) {
            // A cancellation notification can race the producer waking this
            // reader. Let the runner arbitrate by the queued timestamp.
            if TryReadAfterDeadline(out let item) {
                return item
            }
            rethrow
        }
        return (JsonElement(), 0L, 0L)
    }

    private func TryReadAfterDeadline(out item (JsonElement, int64, int64)) bool {
        lock observationGate {
            return observations.Reader.TryRead(out item)
        }
    }

    private func EnqueueObservation(item JsonElement) {
        lock observationGate {
            let _ = observations.Writer.TryWrite((item, clock.GetTimestamp(), sendSequence))
        }
    }

    private func PumpOutputAsync(token CancellationToken) Task[string?] {
        let reader = NdjsonCodec.OpenReader(child.StandardOutput, leaveOpen: true)
        return FinishPumpAsync(PumpLinesAsync(reader, token), reader, token)
    }

    private async func FinishPumpAsync(pump Task, reader StreamReader, token CancellationToken) Task[string?] {
        let (discard, failure) = await DecodePumpAsync(pump, reader, token).ConfigureAwait(false)
        if discard {
            return await DiscardAsync(child.StandardOutput, token, "stdout").ConfigureAwait(false)
        }
        if beforeTerminate != nil && !stop.IsCancellationRequested {
            let code = await rootExit.ConfigureAwait(false)
            if code.HasValue && !stop.IsCancellationRequested {
                // After a spontaneous exit, release the reader once stdout is drained,
                // even if a peer is still waiting for the runner's end-of-outcomes signal.
                let error Exception? = if let detail = ExitFailure(code) { IOException(detail) } else { nil }
                let _ = observations.Writer.TryComplete(error)
            }
        }
        return failure
    }

    private async func DecodePumpAsync(pump Task, reader StreamReader, token CancellationToken) Task[(bool, string?)] {
        using let output = reader
        try {
            await pump.ConfigureAwait(false)
        } catch (OperationCanceledException) when token.IsCancellationRequested {
        } catch (DecoderFallbackException) {
            let _ = observations.Writer.TryComplete(InvalidDataException("driver stdout is not valid UTF-8"))
            return (true, nil)
        } catch (Exception) {
            return (false, ReportPumpFailure("could not read driver output"))
        }
        return (false, nil)
    }

    private async func PumpLinesAsync(reader StreamReader, token CancellationToken) Task {
        var parsing = true
        while let line = await NdjsonCodec.ReadLineAsync(reader, token).ConfigureAwait(false) {
            if parsing {
                try {
                    EnqueueObservation(ParseObservation(line))
                } catch (e InvalidDataException) {
                    // Keep draining even if a command is still being written.
                    parsing = false
                    let _ = observations.Writer.TryComplete(e)
                }
            }
        }
    }

    private func DiscardAsync(stream Stream, token CancellationToken, name string) Task[string?] {
        return FinishDiscardAsync(stream.CopyToAsync(Stream.Null, token), name, token)
    }

    private async func FinishDiscardAsync(copy Task, name string, token CancellationToken) Task[string?] {
        try {
            await copy.ConfigureAwait(false)
        } catch (OperationCanceledException) when token.IsCancellationRequested {
        } catch (Exception) {
            return ReportPumpFailure("could not read driver $name")
        }
        return nil
    }

    private func ReportPumpFailure(message string) string {
        let _ = observations.Writer.TryComplete(IOException(message))
        return message
    }

    private async func ManageAsync() Task[DriverCleanup] {
        var code = await rootExit.ConfigureAwait(false)
        // The lifetime owns lifecycle requests, even if the root exited while
        // a descendant still holds the pipes or the scenario stopped reading.
        let inputError = CloseDriverInput()
        var earlyDrain string? = nil
        if let grace = beforeTerminate {
            if code.HasValue && !stop.IsCancellationRequested {
                earlyDrain = await DrainAfterEarlyExitAsync(code).ConfigureAwait(false)
            }
            await AwaitPeerGraceAsync(grace).ConfigureAwait(false)
            if !code.HasValue {
                code = await FinalExitSnapshotAsync(child.TryGetExitCodeAsync()).ConfigureAwait(false)
            }
        }
        let failure = ExitFailure(code)
        let termination = await TerminateTreeAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false)
        let drain = await DrainPumpsAsync().ConfigureAwait(false)
        await pumps.CancelAsync().ConfigureAwait(false)
        let stdoutError = await stdout.ConfigureAwait(false)
        let stderrError = await stderr.ConfigureAwait(false)
        let outputError = Combine(earlyDrain, Combine(drain, Combine(stdoutError, stderrError)))
        let cleanup = DriverCleanup(termination, outputError, inputError)
        let error = Combine(failure, outputError)
        let completion Exception? = if let message = error { IOException(message) } else { nil }
        let _ = observations.Writer.TryComplete(completion)
        return cleanup
    }

    private func ExitFailure(code int32?) string? ->
        if code.HasValue && code.Value != 0 { "driver exited with code ${code.Value}" } else { nil }

    // A descendant can hold stdout open after the root exits. End the observations
    // (queued replies stay readable) so Execution can publish peer EOF during the grace.
    // On shutdown, stop releases this wait without cancelling the pump. The
    // post-termination drain then decides whether output is complete.
    private func DrainAfterEarlyExitAsync(code int32?) Task[string?] ->
        FinishEarlyExitDrainAsync(stdout.WaitAsync(TimeSpan.FromSeconds(5), clock, stop.Token), code)

    private async func FinishEarlyExitDrainAsync(wait Task, code int32?) Task[string?] {
        try {
            await wait.ConfigureAwait(false)
        } catch (OperationCanceledException) {
            if !stop.IsCancellationRequested {
                rethrow
            }
        } catch (TimeoutException) {
            let detail = "driver output drain timed out; output is incomplete"
            let _ = observations.Writer.TryComplete(IOException(Combine(ExitFailure(code), detail)!!))
            return detail
        }
        return nil
    }

    private async func AwaitPeerGraceAsync(grace Func[Task]) Task {
        try {
            await grace().ConfigureAwait(false)
        } catch (Exception) {
            // A damaged peer state file must not prevent containment cleanup.
        }
    }

    private func WaitForRootAsync() Task[int32?] -> RootResultAsync(waitForExit(stop.Token))

    private async func CollectRootExitAsync() Task[int32?] {
        let code = await WaitForRootAsync().ConfigureAwait(false)
        if code.HasValue || !stop.IsCancellationRequested {
            return code
        }
        return await FinalExitSnapshotAsync(child.TryGetExitCodeAsync()).ConfigureAwait(false)
    }

    private async func RootResultAsync(wait Task[int32]) Task[int32?] {
        try {
            return await wait.ConfigureAwait(false)
        } catch (OperationCanceledException) {
            if !stop.IsCancellationRequested {
                let _ = observations.Writer.TryComplete(IOException("could not read driver exit status"))
            }
            return nil
        } catch (Exception) {
            let _ = observations.Writer.TryComplete(IOException("could not read driver exit status"))
            return nil
        }
    }

    private async func FinalExitSnapshotAsync(snapshot Task[int32?]) Task[int32?] {
        try {
            return await snapshot.ConfigureAwait(false)
        } catch (Exception) {
            return nil
        }
    }

    private func TerminateTreeAsync(grace TimeSpan) Task[string?] -> TerminationResultAsync(terminate(grace))

    private async func TerminationResultAsync(termination Task) Task[string?] {
        try {
            await termination.ConfigureAwait(false)
            return nil
        } catch (e Exception) {
            return if e is TimeoutException { "driver containment cleanup failed: ${e.Message}" }
                else { "driver containment cleanup failed; in-scope processes (root PID ${child.RootPid}) not observable: ${e.Message}" }
        }
    }

    private func DrainPumpsAsync() Task[string?] -> DrainResultAsync(waitForOutput(stdout, stderr))

    private async func DrainResultAsync(drain Task[bool]) Task[string?] {
        try {
            let drained = await drain.ConfigureAwait(false)
            return if drained { nil } else { "driver output drain timed out; output is incomplete" }
        } catch (Exception) {
            return "could not drain driver output"
        }
    }

    private func ParseObservation(line string) JsonElement {
        try {
            return SuiteJson.Parse(line)
        } catch (JsonException) {
            throw InvalidDataException("invalid JSON in driver output")
        } catch (InvalidOperationException) {
            throw InvalidDataException("invalid JSON in driver output")
        } catch (ArgumentException) {
            throw InvalidDataException("invalid JSON in driver output")
        }
    }

    public func CloseInput() {
        // The lifetime snapshots a spontaneous exit before closing stdin and signaling the tree.
        stop.Cancel()
    }

    public func DisposeAsync() ValueTask {
        if disposed {
            return ValueTask.CompletedTask
        }
        disposed = true
        return ValueTask(DisposeCoreAsync())
    }

    private async func DisposeCoreAsync() Task {
        if let error = await FinishCleanupAsync(nil).ConfigureAwait(false) {
            throw IOException(error.Message)
        }
    }

    private func CloseDriverInput() string? {
        try {
            child.StandardInput.Dispose()
            return nil
        } catch (Exception) {
            return "could not close driver stdin"
        }
    }

    internal async func FinishCleanupAsync(retained RetainedDrivers?) Task[ScenarioError?] {
        stop.Cancel()
        let cleanup = await JoinLifetimeAsync().ConfigureAwait(false)
        if cleanup.Unconfirmed != nil && retained != nil {
            retained.Keep(this)
            return cleanup.ToError()
        }
        let release = await ReleaseAsync().ConfigureAwait(false)
        return DriverCleanup(Combine(cleanup.Unconfirmed, release), cleanup.OutputError, cleanup.InputError).ToError()
    }

    private async func JoinLifetimeAsync() Task[DriverCleanup] {
        try {
            return await lifetime.ConfigureAwait(false)
        } catch (e Exception) {
            return DriverCleanup("driver lifetime failed; in-scope processes (root PID ${child.RootPid}) not observable: ${e.Message}", nil, nil)
        }
    }

    internal func RetryUntilEndAsync(token CancellationToken) Task -> FinishRetryAsync(RetryAsync(token))

    private async func RetryAsync(token CancellationToken) Task {
        while !token.IsCancellationRequested {
            if await TerminateTreeAsync(TimeSpan.Zero).ConfigureAwait(false) == nil {
                return
            }
            await Task.Delay(100, token).ConfigureAwait(false)
        }
    }

    private async func FinishRetryAsync(retry Task) Task {
        try {
            await retry.ConfigureAwait(false)
        } catch (OperationCanceledException) { }
        let _ = await ReleaseAsync().ConfigureAwait(false)
    }

    private func ReleaseAsync() Task[string?] {
        stop.Dispose()
        pumps.Dispose()
        return ReleaseResultAsync(child.DisposeAsync())
    }

    private async func ReleaseResultAsync(release ValueTask) Task[string?] {
        try {
            await release.ConfigureAwait(false)
            return nil
        } catch (e Exception) {
            return "driver containment release failed: ${e.Message}"
        }
    }
}
