package DotnetDriverFixture

import Galaxy.Conformance
import Galaxy.Conformance.Dotnet
import Galaxy.Conformance.Peer
import System
import System.Diagnostics
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks

func Main(args []string) int32 {
    using let client = FixtureClient()
    return DriverShell.Run(args, driver -> {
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

// A single-connection client for selftest-001 only. No raw RPC paths or
// fixture registrations are linked into the SDK driver executable.
internal class FixtureClient : IDisposable {
    private var connection WireConnection? = nil
    private var child Process? = nil
    private var drain Task = Task.CompletedTask
    private var reader ContentLengthReader? = nil
    private var writer ContentLengthWriter? = nil
    private var nextId int32 = 0
    private let calls SemaphoreSlim = SemaphoreSlim(1, 1)

    internal func Configure(options JsonElement) Task[JsonElement] {
        connection = WireConnection(options)
        return Task.FromResult(JsonElement())
    }

    internal func Start() Task[JsonElement] {
        guard let options = connection else { throw InvalidOperationException("client.new required") }
        if child != nil { throw InvalidOperationException("already started") }
        let start = ProcessStartInfo{
            FileName: options.Path, UseShellExecute: false, CreateNoWindow: true,
            RedirectStandardInput: true, RedirectStandardOutput: true, RedirectStandardError: true
        }
        for arg in options.Args {
            start.ArgumentList.Add(arg)
        }
        let process = Process.Start(start) ?? throw IOException("peer did not start")
        child = process
        drain = process.StandardError.BaseStream.CopyToAsync(Stream.Null)
        reader = ContentLengthReader(process.StandardOutput.BaseStream)
        writer = ContentLengthWriter(process.StandardInput.BaseStream)
        return Task.FromResult(JsonElement())
    }

    internal async func CallAsync(request JsonElement, token CancellationToken) Task[JsonElement] {
        await calls.WaitAsync(token)
        try {
            guard let input = reader, let output = writer else { throw InvalidOperationException("client.start required") }
            nextId++
            using let stream = MemoryStream()
            using let json = Utf8JsonWriter(stream, JsonWriterOptions{MaxDepth: SuiteJson.MaxDepth})
            json.WriteStartObject()
            json.WriteString("jsonrpc", "2.0")
            json.WriteNumber("id", nextId)
            json.WriteString("method", SuiteJson.Text(request, "method"))
            json.WritePropertyName("params")
            request.GetProperty("params").WriteTo(json)
            json.WriteEndObject()
            json.Flush()
            await output.WriteFrameAsync(PeerJson.ParseBytes(stream.ToArray()), token)
            let response = await input.ReadFrameAsync(token)
            if response.ValueKind != JsonValueKind.Object || SuiteJson.Text(response, "jsonrpc") != "2.0" ||
               response.GetProperty("id").GetInt32() != nextId {
                throw InvalidDataException("unexpected peer response")
            }
            return response.GetProperty("result")
        } finally {
            let _ = calls.Release()
        }
    }

    internal async func StopAsync() Task[JsonElement] {
        if let process = child {
            child = nil
            reader = nil
            writer = nil
            using let owned = process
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
                await drain.WaitAsync(TimeSpan.FromSeconds(1))
            }
        }
        return SuiteJson.Parse("[]")
    }

    public func Dispose() {
        let _ = StopAsync().GetAwaiter().GetResult()
    }
}
