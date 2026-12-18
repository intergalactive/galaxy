package Galaxy.Conformance

import Galaxy.Base.Processes
import System
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

public interface IDriver {
    func SendAsync(step JsonElement, token CancellationToken) Task;
    // Undefined indicates clean EOF, not a JSON null.
    func ReadAsync(token CancellationToken) Task[JsonElement];
    func CloseInput();
}

// Test-only interactive NDJSON until shared framing lands.
public class DriverProcess : IDriver, IAsyncDisposable {
    private let child ProcessContainment
    private let lifetime Task[string?]
    private let stop CancellationTokenSource = CancellationTokenSource()
    private let pumps CancellationTokenSource = CancellationTokenSource()
    private let stdout Task
    private let stderr Task
    // Applying backpressure here could block stdout while the runner is writing stdin.
    private let observations Channel[JsonElement] = Channel.CreateUnbounded[JsonElement](
        UnboundedChannelOptions{SingleReader: true})
    private var disposed bool

    private init(child ProcessContainment) {
        this.child = child
        stdout = PumpOutputAsync(pumps.Token)
        stderr = DiscardAsync(child.StandardError, pumps.Token, "stderr")
        lifetime = ManageAsync()
    }

    shared {
        public async func StartAsync(path string, token CancellationToken = default(CancellationToken)) Task[DriverProcess] {
            let launch = ContainmentLaunch(Path.GetFullPath(path), []string{"--conformance-protocol", "1"})
            let child = await ProcessContainment.StartAsync(launch, SupervisorHost(), token)
            return DriverProcess(child)
        }

        private func SupervisorHost() ContainmentLaunch {
            let exe = Environment.ProcessPath ?? throw InvalidOperationException("Cannot locate the supervisor executable.")
            if String.Equals(Path.GetFileNameWithoutExtension(exe), "dotnet", StringComparison.OrdinalIgnoreCase) {
                return ContainmentLaunch(exe, []string{Path.Combine(AppContext.BaseDirectory, "Galaxy.Conformance.Runner.dll")})
            }
            return ContainmentLaunch(exe)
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

    public async func SendAsync(step JsonElement, token CancellationToken) Task {
        let line = Encoding.UTF8.GetBytes(step.GetRawText() + "\n")
        await child.StandardInput.WriteAsync(line.AsMemory(), token)
        await child.StandardInput.FlushAsync(token)
    }

    public async func ReadAsync(token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        while await observations.Reader.WaitToReadAsync(token) {
            if observations.Reader.TryRead(out let item) {
                return item
            }
        }
        return JsonElement()
    }

    private func PumpOutputAsync(token CancellationToken) Task {
        let reader = StreamReader(child.StandardOutput, UTF8Encoding(false, true),
                                  detectEncodingFromByteOrderMarks: false, leaveOpen: true)
        return FinishPumpAsync(PumpLinesAsync(reader, token), reader, token)
    }

    private async func FinishPumpAsync(pump Task, reader StreamReader, token CancellationToken) Task {
        if await DecodePumpAsync(pump, reader).ConfigureAwait(false) {
            await DiscardAsync(child.StandardOutput, token, "stdout").ConfigureAwait(false)
        }
    }

    private async func DecodePumpAsync(pump Task, reader StreamReader) Task[bool] {
        using let output = reader
        try {
            await pump.ConfigureAwait(false)
        } catch (OperationCanceledException) {
        } catch (DecoderFallbackException) {
            let _ = observations.Writer.TryComplete(InvalidDataException("driver stdout is not valid UTF-8"))
            return true
        } catch (Exception) {
            let _ = observations.Writer.TryComplete(IOException("could not read driver output"))
        }
        return false
    }

    private async func PumpLinesAsync(reader StreamReader, token CancellationToken) Task {
        var parsing = true
        while let line = await reader.ReadLineAsync(token).ConfigureAwait(false) {
            if parsing {
                try {
                    let _ = observations.Writer.TryWrite(ParseObservation(line))
                } catch (e InvalidDataException) {
                    // Keep draining even if a command is still being written.
                    parsing = false
                    let _ = observations.Writer.TryComplete(e)
                }
            }
        }
    }

    private func DiscardAsync(stream Stream, token CancellationToken, name string) Task {
        return FinishDiscardAsync(stream.CopyToAsync(Stream.Null, token), name)
    }

    private async func FinishDiscardAsync(copy Task, name string) Task {
        try {
            await copy.ConfigureAwait(false)
        } catch (OperationCanceledException) {
        } catch (Exception) {
            let _ = observations.Writer.TryComplete(IOException("could not read driver $name"))
        }
    }

    private async func ManageAsync() Task[string?] {
        let failure = await WaitForRootAsync().ConfigureAwait(false)
        // The lifetime owns lifecycle requests, even if the root exited while
        // a descendant still holds the pipes or the scenario stopped reading.
        let termination = await TerminateTreeAsync().ConfigureAwait(false)
        let drain = await DrainPumpsAsync().ConfigureAwait(false)
        await pumps.CancelAsync().ConfigureAwait(false)
        await stdout.ConfigureAwait(false)
        await stderr.ConfigureAwait(false)
        let cleanup = Combine(termination, drain)
        let error = Combine(failure, cleanup)
        let completion Exception? = if let message = error { IOException(message) } else { nil }
        let _ = observations.Writer.TryComplete(completion)
        return cleanup
    }

    private func WaitForRootAsync() Task[string?] -> RootResultAsync(child.WaitForExitAsync(stop.Token))

    private async func RootResultAsync(wait Task[int32]) Task[string?] {
        try {
            let code = await wait.ConfigureAwait(false)
            return if code == 0 { nil } else { "driver exited with code $code" }
        } catch (OperationCanceledException) {
            return if stop.IsCancellationRequested { nil } else { "could not read driver exit status" }
        } catch (Exception) {
            return "could not read driver exit status"
        }
    }

    private func TerminateTreeAsync() Task[string?] -> TerminationResultAsync(child.TerminateAsync(TimeSpan.Zero))

    private async func TerminationResultAsync(termination Task) Task[string?] {
        try {
            await termination.ConfigureAwait(false)
            return nil
        } catch (e Exception) {
            return "driver containment cleanup failed: ${e.Message}"
        }
    }

    private func DrainPumpsAsync() Task[string?] -> DrainResultAsync(child.DrainOutputAsync(stdout, stderr, TimeSpan.FromSeconds(5)))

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
        child.StandardInput.Dispose()
    }

    public func DisposeAsync() ValueTask {
        if disposed {
            return ValueTask.CompletedTask
        }
        disposed = true
        return ValueTask(DisposeCoreAsync())
    }

    private async func DisposeCoreAsync() Task {
        let failure = await StopLifetimeAsync().ConfigureAwait(false)
        let release = await ReleaseAsync().ConfigureAwait(false)
        if let message = Combine(failure, release) {
            throw IOException(message)
        }
    }

    private async func StopLifetimeAsync() Task[string?] {
        var close string? = nil
        try {
            CloseInput()
        } catch (Exception) {
            close = "could not close driver stdin"
        }
        stop.Cancel()
        return Combine(close, await JoinLifetimeAsync().ConfigureAwait(false))
    }

    private async func JoinLifetimeAsync() Task[string?] {
        try {
            return await lifetime.ConfigureAwait(false)
        } catch (e Exception) {
            return "driver lifetime failed: ${e.Message}"
        }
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
