package DotnetDriverFixture

import Galaxy.Conformance
import Galaxy.Conformance.Dotnet
import Galaxy.Conformance.Peer
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks

async func Main(args []string) Task[int32] {
    using let client = FixtureClient()
    return await DriverShell.RunEntryAsync(args, driver -> {
        driver.Ops.Register("fixture.echo", (value, token) -> Task.FromResult(value))
        driver.Ops.Register("client.ping", (args, token) -> InvokeHandlerAsync(driver, args, token))
        driver.Ops.Register("client.new", (options, token) -> client.Configure(options))
        driver.Ops.Register("client.start", (options, token) -> client.Start())
        driver.Ops.Register("rpc", (request, token) -> client.CallAsync(request, token))
        driver.Ops.Register("client.stop", (options, token) -> client.StopAsync())
    })
}

async func InvokeHandlerAsync(driver DriverShell, args JsonElement, token CancellationToken) Task[JsonElement] {
    let handler = driver.Bind("handler", args.GetProperty("handler"))
    let result = await handler.InvokeAsync(args.GetProperty("input"), token)
    return result.Value
}

// Only the fixture host links this raw client. A stop owns the instance it
// detaches, even when the next start runs before that instance has exited.
internal class FixtureClient : IDisposable {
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

    internal async func StopAsync() Task[JsonElement] {
        var instance PeerInstance? = nil
        lock gate {
            instance = current
            current = nil
        }
        if let peer = instance { await peer.StopAsync() }
        return SuiteJson.Parse("[]")
    }

    public func Dispose() {
        lock gate { disposed = true }
        let _ = StopAsync().GetAwaiter().GetResult()
    }
}

internal class PeerCall {
    internal let Reply TaskCompletionSource[JsonElement] = TaskCompletionSource[JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)
    internal var CancelWrite Task = Task.CompletedTask
}

internal class PeerInstance {
    private let process Process
    private let drain Task
    private let reader ContentLengthReader
    private let writer ContentLengthWriter
    private let pump Task
    private let calls Dictionary[int32, PeerCall] = Dictionary[int32, PeerCall]()
    private let cancelled HashSet[int32] = HashSet[int32]()
    private var nextId int32 = 0
    private var closed Exception? = nil

    internal init(options WireConnection) {
        let start = ProcessStartInfo{
            FileName: options.Path, UseShellExecute: false, CreateNoWindow: true,
            RedirectStandardInput: true, RedirectStandardOutput: true, RedirectStandardError: true
        }
        for arg in options.Args {
            start.ArgumentList.Add(arg)
        }
        process = Process.Start(start) ?? throw IOException("peer did not start")
        drain = process.StandardError.BaseStream.CopyToAsync(Stream.Null)
        reader = ContentLengthReader(process.StandardOutput.BaseStream)
        writer = ContentLengthWriter(process.StandardInput.BaseStream)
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
                let response = await reader.ReadFrameAsync(CancellationToken.None)
                if response.ValueKind == JsonValueKind.Undefined {
                    throw EndOfStreamException("peer closed its output")
                }
                if response.ValueKind != JsonValueKind.Object || SuiteJson.Text(response, "jsonrpc") != "2.0" {
                    throw InvalidDataException("unexpected peer response")
                }
                let id = response.GetProperty("id").GetInt32()
                lock calls {
                    if calls.Remove(id, out let call) {
                        let _ = call.Reply.TrySetResult(response)
                    } else if !cancelled.Remove(id) {
                        throw InvalidDataException("unexpected peer response id $id")
                    }
                }
            }
        } catch (e Exception) {
            CloseCalls(e)
        }
    }

    private func CloseCalls(error Exception) {
        lock calls {
            if closed != nil { return }
            closed = error
            for call in calls.Values {
                let _ = call.Reply.TrySetException(error)
            }
            calls.Clear()
            cancelled.Clear()
        }
    }

    internal async func StopAsync() Task {
        using let owned = process
        CloseCalls(IOException("client stopped"))
        try {
            process.StandardInput.Close()
            await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(2))
        } catch (TimeoutException) {
            // An incomplete script must not leave a peer behind at EOF.
        } finally {
            if !process.HasExited {
                try {
                    process.Kill(true)
                } catch (InvalidOperationException) {
                    // The peer exited between the check and the kill.
                }
                await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(1))
            }
            await Task.WhenAll(drain, pump).WaitAsync(TimeSpan.FromSeconds(1))
        }
    }
}
