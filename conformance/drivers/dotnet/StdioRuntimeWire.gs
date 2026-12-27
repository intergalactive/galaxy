package Galaxy.Conformance.Dotnet

import Galaxy.Base.Protocol
import Galaxy.Conformance
import System
import System.Collections.Generic
import System.Diagnostics
import System.Globalization
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

// The sequential wire probe checks stdout order without an SDK dispatcher.
internal sealed class StdioRuntimeWire : IAsyncDisposable {
    private let beforeReply Queue[JsonElement] = Queue[JsonElement]()
    private var child Process?
    private var stderr Task = Task.CompletedTask
    private var nextId int32
    private var shutdownStarted int64?
    internal prop IsOpen bool -> child != nil

    internal func Register(driver DriverShell) {
        driver.Ops.Register("runtime.open", (args, _) -> Task.FromResult(Open(args)))
        driver.Ops.Register("runtime.event", (_, token) -> ReadEventAsync(token))
        driver.Ops.Register("runtime.exit", (_, token) -> WaitForExitAsync(token))
    }

    private func Open(args JsonElement) JsonElement {
        if IsOpen { throw InvalidOperationException("runtime already open") }
        let data = SuiteJson.Text(args, "dataDirectory")
        let executable = if OperatingSystem.IsWindows() { "galaxy-runtime.exe" } else { "galaxy-runtime" }
        let options = ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, executable))
        options.UseShellExecute = false
        options.RedirectStandardInput = true
        options.RedirectStandardOutput = true
        options.RedirectStandardError = true
        options.StandardInputEncoding = UTF8Encoding(false)
        options.ArgumentList.Add("--data-dir")
        options.ArgumentList.Add(data)
        options.ArgumentList.Add("--framing")
        options.ArgumentList.Add("ndjson")
        let runtime = Process.Start(options) ?? throw InvalidOperationException("could not start galaxy-runtime")
        child = runtime
        stderr = runtime.StandardError.BaseStream.CopyToAsync(Stream.Null)
        return JsonElement()
    }

    internal async func CallAsync(args JsonElement, token CancellationToken) Task[JsonElement] {
        let runtime = RequireChild()
        let method = SuiteJson.Text(args, "method")
        nextId++
        let id = nextId.ToString(CultureInfo.InvariantCulture)
        let parameters = args.GetProperty("params").GetRawText()
        let encoded = JsonEncodedText.Encode(method).ToString()
        let request = "{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"$encoded\",\"params\":$parameters}"
        if method == "runtime.shutdown" { shutdownStarted = Stopwatch.GetTimestamp() }
        await runtime.StandardInput.WriteLineAsync(request.AsMemory(), token).ConfigureAwait(false)
        await runtime.StandardInput.FlushAsync(token).ConfigureAwait(false)
        let replyFirst = args.TryGetProperty("replyFirst", out let first) && first.GetBoolean()
        for {
            let frame = await ReadFrameAsync(token).ConfigureAwait(false)
            if frame.TryGetProperty("id", out let replyId) {
                if replyId.GetInt32() != nextId || !frame.TryGetProperty("result", out let result) {
                    throw InvalidDataException("Unexpected runtime RPC reply: " + frame.GetRawText())
                }
                return result
            }
            if !IsSessionEvent(frame) { continue }
            if replyFirst { throw InvalidDataException("Session event preceded the $method reply: " + frame.GetRawText()) }
            beforeReply.Enqueue(frame)
        }
    }

    private async func ReadEventAsync(token CancellationToken) Task[JsonElement] {
        if beforeReply.TryDequeue(out let pending) { return pending }
        for {
            let frame = await ReadFrameAsync(token).ConfigureAwait(false)
            if IsSessionEvent(frame) { return frame }
        }
    }

    private func IsSessionEvent(frame JsonElement) bool ->
        frame.TryGetProperty("method", out let method) && method.GetString() == "session.event"

    private async func ReadFrameAsync(token CancellationToken) Task[JsonElement] {
        let line = await RequireChild().StandardOutput.ReadLineAsync(token).ConfigureAwait(false)
        return JsonElement.Parse(line ?? throw EndOfStreamException("galaxy-runtime closed stdout"))
    }

    private async func WaitForExitAsync(token CancellationToken) Task[JsonElement] {
        let start = shutdownStarted ?? throw InvalidOperationException("runtime.shutdown required")
        let runtime = RequireChild()
        await runtime.WaitForExitAsync(token).ConfigureAwait(false)
        if Stopwatch.GetElapsedTime(start) >= Limits.ServerShutdownTimeout {
            throw TimeoutException("galaxy-runtime exceeded the server shutdown budget")
        }
        return JsonElement.Parse(runtime.ExitCode.ToString(CultureInfo.InvariantCulture))
    }

    private func RequireChild() Process -> child ?? throw InvalidOperationException("runtime.open required")

    public async func DisposeAsync() ValueTask {
        if let runtime = child {
            using let process = runtime
            Terminate(runtime)
            using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(3))
            await runtime.WaitForExitAsync(deadline.Token).ConfigureAwait(false)
            await stderr.WaitAsync(deadline.Token).ConfigureAwait(false)
        }
    }

    private func Terminate(runtime Process) {
        try {
            if !runtime.HasExited { runtime.Kill(true) }
        } catch (InvalidOperationException) when (runtime.HasExited) {}
    }
}
