package Galaxy.Conformance

import System
import System.ComponentModel
import System.Diagnostics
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

// Test-only NDJSON until shared framing lands. This transport needs interactive
// stdin rather than the single byte buffer accepted by ChildProcessRunner.
public class DriverProcess : IDriver, IDisposable {
    private let child Process
    private let stderr Task
    private let stdout Task
    private let stop CancellationTokenSource = CancellationTokenSource()
    // Applying backpressure here could block stdout while the runner is writing stdin.
    private let observations Channel[JsonElement] = Channel.CreateUnbounded[JsonElement](
        UnboundedChannelOptions{SingleReader: true, SingleWriter: true})
    private var disposed int32 = 0

    public init(path string) {
        let utf8 = UTF8Encoding(false, true)
        let start = ProcessStartInfo{
            FileName: path, UseShellExecute: false, CreateNoWindow: true,
            RedirectStandardInput: true, StandardInputEncoding: utf8,
            RedirectStandardOutput: true, StandardOutputEncoding: utf8,
            RedirectStandardError: true
        }
        start.ArgumentList.Add("--conformance-protocol")
        start.ArgumentList.Add("1")
        child = Process.Start(start)!!
        child.StandardInput.NewLine = "\n"
        stderr = child.StandardError.BaseStream.CopyToAsync(Stream.Null)
        stdout = DrainOutputAsync(stop.Token)
    }

    public async func SendAsync(step JsonElement, token CancellationToken) Task {
        let line = step.GetRawText()
        await child.StandardInput.WriteLineAsync(line.AsMemory(), token)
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

    private async func DrainOutputAsync(token CancellationToken) Task {
        var failure Exception? = nil
        try {
            while let line = await child.StandardOutput.ReadLineAsync(token).ConfigureAwait(false) {
                if failure == nil {
                    try {
                        let _ = observations.Writer.TryWrite(ParseObservation(line))
                    } catch (e InvalidDataException) {
                        // Keep draining even if a command is still being written.
                        failure = e
                        let _ = observations.Writer.TryComplete(failure)
                    }
                }
            }
            await child.WaitForExitAsync(token).ConfigureAwait(false)
            await stderr.WaitAsync(token).ConfigureAwait(false)
            if child.ExitCode != 0 {
                failure = IOException("driver exited with code ${child.ExitCode}")
            }
        } catch (OperationCanceledException) {
        } catch (DecoderFallbackException) {
            failure = InvalidDataException("driver stdout is not valid UTF-8")
        } catch (Exception) {
            failure = IOException("could not read driver output")
        } finally {
            let _ = observations.Writer.TryComplete(failure)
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
        child.StandardInput.Close()
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        stop.Cancel()
        // A driver can exit between HasExited and Kill. Keep the scenario's
        // diagnostic rather than reporting a teardown race as the failure.
        try {
            if !child.HasExited {
                child.Kill(true)
                let _ = child.WaitForExit(1000)
            }
        } catch (InvalidOperationException) {
        } catch (Win32Exception) {
        } finally {
            stdout.GetAwaiter().GetResult()
            child.Dispose()
            stop.Dispose()
        }
    }
}
