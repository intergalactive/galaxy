package DotnetDriverFixture

import Galaxy.Conformance
import Galaxy.Conformance.Dotnet
import Galaxy.Conformance.Patterns
import Galaxy.Conformance.Peer
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Conformance.Tests")

async func Main(args []string) Task[int32] {
    let client = FixtureClient()
    let code = await DriverShell.RunEntryAsync(args, driver -> {
        driver.Ops.Register("fixture.echo", (value, token) -> Task.FromResult(value))
        driver.Ops.Register("client.ping", (args, token) -> InvokeHandlerAsync(driver, args, token))
        driver.Ops.Register("client.new", (options, token) -> client.Configure(options))
        driver.Ops.Register("client.start", (options, token) -> client.Start())
        driver.Ops.Register("rpc", (request, token) -> client.CallAsync(request, token))
        driver.Ops.Register("client.stop", (options, token) -> client.StopAsync(token))
    })
    try {
        await client.ShutdownAsync(graceful: code == 0)
    } catch (e Exception) {
        Console.Error.WriteLine("driver: ${e.Message}")
        return 1
    }
    return code
}

async func InvokeHandlerAsync(driver DriverShell, args JsonElement, token CancellationToken) Task[JsonElement] {
    let handler = driver.Bind("handler", args.GetProperty("handler"))
    let result = await handler.InvokeAsync(args.GetProperty("input"), token)
    return result.Value
}

// Only the fixture host links this raw client. A stop owns the instance it
// detaches, even when the next start runs before that instance has exited.
internal class FixtureClient {
    private let gate Object = Object()
    private var connection WireConnection? = nil
    private var current PeerInstance? = nil
    private var disposed bool = false

    internal func Configure(options JsonElement) Task[JsonElement] {
        lock gate {
            ObjectDisposedException.ThrowIf(disposed, this)
            connection = WireConnection(options)
        }
        return Task.FromResult(JsonElement())
    }

    internal func Start() Task[JsonElement] {
        lock gate {
            ObjectDisposedException.ThrowIf(disposed, this)
            guard let options = connection else { throw InvalidOperationException("client.new required") }
            if current != nil { throw InvalidOperationException("already started") }
            current = PeerInstance(options)
        }
        return Task.FromResult(JsonElement())
    }

    internal func CallAsync(request JsonElement, token CancellationToken) Task[JsonElement] {
        lock gate {
            guard let peer = current else { throw InvalidOperationException("client.start required") }
            return peer.CallAsync(request, token)
        }
    }

    internal async func StopAsync(token CancellationToken) Task[JsonElement] {
        var instance PeerInstance? = nil
        lock gate {
            instance = current
            current = nil
        }
        if let peer = instance { await peer.StopAsync(token) }
        return SuiteJson.Parse("[]")
    }

    internal async func ShutdownAsync(graceful bool) Task {
        lock gate { disposed = true }
        // On normal EOF, the runner's containment deadline owns the grace period.
        try {
            let _ = await StopAsync(CancellationToken(!graceful))
        } catch (OperationCanceledException) {
            if graceful { rethrow }
        }
    }
}

internal class PeerCall {
    internal let Reply TaskCompletionSource[JsonElement] = TaskCompletionSource[JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)
    internal var CancelWrite Task = Task.CompletedTask
}

internal class PeerInstance {
    private let process Process
    private let stdin StreamWriter
    private let stdout StreamReader
    private let stderr StreamReader
    private let reading CancellationTokenSource = CancellationTokenSource()
    private let drain Task
    private let reader ContentLengthReader
    private let writer ContentLengthWriter
    private let pump Task
    private let calls Dictionary[int32, PeerCall] = Dictionary[int32, PeerCall]()
    private let cancelled HashSet[int32] = HashSet[int32]()
    private var nextId int32 = 0
    private var closed Exception? = nil

    internal convenience init(options WireConnection) {
        init(Launch(options))
    }

    shared {
        private func Launch(options WireConnection) Process {
            let start = ProcessStartInfo{
                FileName: options.Path, UseShellExecute: false, CreateNoWindow: true,
                RedirectStandardInput: true, RedirectStandardOutput: true, RedirectStandardError: true
            }
            for arg in options.Args {
                start.ArgumentList.Add(arg)
            }
            return Process.Start(start) ?? throw IOException("peer did not start")
        }
    }

    internal init(process Process) {
        this.process = process
        stdin = process.StandardInput
        stdout = process.StandardOutput
        stderr = process.StandardError
        drain = stderr.BaseStream.CopyToAsync(Stream.Null, reading.Token)
        reader = ContentLengthReader(stdout.BaseStream)
        writer = ContentLengthWriter(stdin.BaseStream)
        pump = ReadRepliesAsync()
    }

    internal async func CallAsync(request JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let id = Interlocked.Increment(ref nextId)
        let frame = Request(id, request)
        let call = PeerCall()
        lock calls {
            if let error = closed { throw error }
            calls.Add(id, call)
        }
        try {
            // Never interrupt a partial frame or the shared reader. Enqueue
            // cancellation behind this request on the same serialized writer.
            let write = writer.WriteFrameAsync(frame, CancellationToken.None)
            using let registration = token.Register(() -> Cancel(id, token))
            await write
            let response = await call.Reply.Task
            return response.GetProperty("result")
        } finally {
            lock calls { let _ = calls.Remove(id) }
            await call.CancelWrite
        }
    }

    private func Request(id int32, request JsonElement) JsonElement {
        using let stream = MemoryStream()
        using let json = Utf8JsonWriter(stream, JsonWriterOptions{MaxDepth: SuiteJson.MaxDepth})
        json.WriteStartObject()
        json.WriteString("jsonrpc", "2.0")
        json.WriteNumber("id", id)
        json.WriteString("method", SuiteJson.Text(request, "method"))
        json.WritePropertyName("params")
        request.GetProperty("params").WriteTo(json)
        json.WriteEndObject()
        json.Flush()
        return PeerJson.ParseBytes(stream.ToArray())
    }

    private func Cancel(id int32, token CancellationToken) {
        lock calls {
            if !calls.Remove(id, out let call) { return }
            let _ = cancelled.Add(id)
            let frame = PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"method\":\"$$/cancelRequest\",\"params\":{\"id\":$id}}")
            call.CancelWrite = writer.WriteFrameAsync(frame, CancellationToken.None)
            let _ = call.Reply.TrySetCanceled(token)
        }
    }

    private async func ReadRepliesAsync() Task {
        try {
            while true {
                let response = await reader.ReadFrameAsync(reading.Token)
                if response.ValueKind == JsonValueKind.Undefined {
                    CloseCalls(EndOfStreamException("peer closed its output"))
                    return
                }
                let id = ResponseId(response)
                lock calls {
                    if calls.Remove(id, out let call) {
                        let _ = call.Reply.TrySetResult(response)
                    } else if !cancelled.Remove(id) {
                        throw InvalidDataException("unexpected peer response ID")
                    }
                }
            }
        } catch (e Exception) {
            CloseCalls(e)
            if e is InvalidDataException || !reading.IsCancellationRequested ||
               !(e is OperationCanceledException || e is IOException || e is ObjectDisposedException) {
                rethrow
            }
        } finally {
            lock calls { cancelled.Clear() }
        }
    }

    private func ResponseId(response JsonElement) int32 {
        if response.ValueKind != JsonValueKind.Object ||
           !response.TryGetProperty("jsonrpc", out let version) || version.ValueKind != JsonValueKind.String ||
           version.GetString() != "2.0" || response.TryGetProperty("method", out _) ||
           !response.TryGetProperty("id", out let field) || !ExactJsonNumber.TryGetInt32(field, out let id) {
            throw InvalidDataException("invalid peer response envelope")
        }
        let hasResult = response.TryGetProperty("result", out _)
        let hasError = response.TryGetProperty("error", out let error)
        if hasResult == hasError || (hasError &&
           (error.ValueKind != JsonValueKind.Object || !error.TryGetProperty("code", out let code) ||
            !ExactJsonNumber.TryGetIntegerKey(code, out _) ||
            !error.TryGetProperty("message", out let message) || message.ValueKind != JsonValueKind.String)) {
            throw InvalidDataException("invalid peer response envelope")
        }
        return id
    }

    private func CloseCalls(error Exception) {
        lock calls {
            if closed != nil { return }
            closed = error
            for call in calls.Values {
                let _ = call.Reply.TrySetException(error)
            }
            calls.Clear()
        }
    }

    internal async func StopAsync(token CancellationToken) Task {
        using let owned = process
        using let pumpLifetime = reading
        CloseCalls(IOException("client stopped"))
        let exited = process.WaitForExitAsync()
        var failure Exception? = nil
        try {
            stdin.Dispose()
            // The runner owns both the explicit stop deadline and EOF grace.
            // A scripted exit can be nonzero; the runner verifies the recorded verdict.
            await WaitForShutdownAsync(exited, token)
        } catch (e Exception) {
            failure = e
            try {
                await KillAndReapAsync(exited)
            } catch (cleanup Exception) {
                e.Data["peer process cleanup"] = cleanup
            }
            rethrow
        } finally {
            try {
                await CloseReadPipesAsync()
            } catch (cleanup Exception) {
                if let original = failure {
                    original.Data["peer read pipe cleanup"] = cleanup
                } else {
                    rethrow
                }
            }
        }
    }

    private async func WaitForShutdownAsync(exited Task, token CancellationToken) Task {
        token.ThrowIfCancellationRequested()
        // Waiting for exit alone can deadlock if a faulted pump leaves a full pipe.
        let pending = List[Task]{pump, drain, exited}
        while pending.Count != 0 {
            let completed = await Task.WhenAny(pending).WaitAsync(token)
            await completed
            let _ = pending.Remove(completed)
        }
    }

    private async func KillAndReapAsync(exited Task) Task {
        if !process.HasExited {
            try {
                process.Kill(true)
            } catch (InvalidOperationException) {
                if !process.HasExited { rethrow }
            }
        }
        await exited.WaitAsync(TimeSpan.FromSeconds(5))
    }

    private async func CloseReadPipesAsync() Task {
        reading.Cancel()
        try {
            stdout.Dispose()
        } finally {
            stderr.Dispose()
        }
        try {
            await Task.WhenAll(drain, pump).WaitAsync(TimeSpan.FromSeconds(5))
        } catch (TimeoutException) {
            throw IOException("peer read pumps did not stop after closing their streams")
        } catch (Exception) {
            // StopAsync already observed clean-path faults; forced teardown
            // can cancel or close the streams while reads are pending.
        }
    }
}
