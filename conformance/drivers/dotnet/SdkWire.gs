package Galaxy.Conformance.Dotnet

import Galaxy.Base.Protocol
import Galaxy.Base.Time
import Galaxy.Conformance
import Galaxy.Sdk
import System
import System.Collections.Generic
import System.IO
import System.IO.Pipelines
import System.Linq
import System.Runtime.ExceptionServices
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal class SdkWire : IAsyncDisposable {
    private let notices Channel[JsonElement] = Channel.CreateUnbounded[JsonElement]()
    private var client GalaxyClient?
    private var peer WireChild?
    private var deadline WireDeadline?

    internal func Register(driver DriverShell) {
        driver.Errors.Register[GalaxyClientOptionsException]("optionsError", nil, error -> error.Problems.ToArray())
        driver.Errors.Register[GalaxyStartupException]("startupFailed")
        driver.Errors.Register[GalaxyRpcException]("rpcError", error -> error.Code, nil)
        driver.Errors.Register[GalaxyProtocolException]("disconnected")
        driver.Ops.Register("client.new", NewAsync)
        driver.Ops.Register("client.start", async (_, token) -> {
            await Client().StartAsync(token)
            return JsonElement()
        })
        driver.Ops.Register("client.forceStop", async (_, token) -> {
            await Client().ForceStopAsync(token)
            return JsonElement()
        })
        driver.Ops.Register("client.stop", async (_, _) -> Errors(await Client().StopAsync()))
        driver.Ops.Register("rpc", (args, token) -> Client().CallAsync(
            SuiteJson.Text(args, "method"), args.GetProperty("params"), token))
        driver.Ops.Register("peer.read", (_, token) -> Peer().ReadAsync(token))
        driver.Ops.Register("peer.write", (args, token) -> Peer().WriteAsync(SuiteJson.Text(args, "body"), token))
        driver.Ops.Register("peer.notification", (_, token) -> notices.Reader.ReadAsync(token).AsTask())
        driver.Ops.Register("peer.exit", async (args, token) -> {
            await Peer().ExitAsync(args.GetProperty("code").GetInt32(), token).ConfigureAwait(false)
            return JsonElement()
        })
        driver.Ops.Register("peer.advance", async (_, token) -> {
            let clock = deadline ?? throw InvalidOperationException("no startup deadline configured")
            await Peer().DrainDiagnosticsAsync(token)
            await clock.FireAsync(token)
            return JsonElement()
        })
        driver.Ops.Register("peer.teardown", TeardownAsync)
    }

    private func Client() GalaxyClient -> client ?? throw InvalidOperationException("client.new required")
    private func Peer() WireChild -> peer ?? throw InvalidOperationException("no scripted child configured")

    private func NewAsync(args JsonElement, token CancellationToken) Task[JsonElement] {
        if client != nil { throw InvalidOperationException("client already created") }
        let fixture = if args.TryGetProperty("fixture", out let kind) { kind.GetString() } else { nil }
        let data = SuiteJson.Text(args, "dataDirectory")
        let options = GalaxyClientOptions{DataDirectory: data}
        if args.TryGetProperty("sessionIdleTimeoutSeconds", out let idle) { options.SessionIdleTimeoutSeconds = idle.GetInt32() }
        if args.TryGetProperty("runtimeMemoryLimitBytes", out let memory) { options.RuntimeMemoryLimitBytes = memory.GetInt64() }
        if fixture == "launch-refusal" {
            let executable = OperatingSystem.IsWindows() ? "galaxy-runtime.exe" : "galaxy-runtime"
            options.Connection = RuntimeConnection.ForTcp(port: 0, path: Path.Combine(AppContext.BaseDirectory, executable),
                args: []string{"--host=localhost"})
            client = GalaxyClient(options)
        } else if fixture == "readiness" || fixture == "connect" || fixture == "exit" || fixture == "stdio" {
            let tcp = fixture != "stdio"
            let readiness = fixture == "readiness" ? "waiting\n" :
                (fixture == "connect" ? "Runtime listening on port 1234\n" : nil)
            let child = WireChild(readiness, args.TryGetProperty("stderr", out let stderr) ? stderr.GetString()!! : "")
            peer = child
            let connect = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            let clock = WireDeadline(fixture == "connect" ? 10000 : 30000)
            deadline = clock
            options.Connection = tcp ? RuntimeConnection.ForTcp(framing: RuntimeFraming.Ndjson) :
                RuntimeConnection.ForStdio(framing: RuntimeFraming.Ndjson)
            client = GalaxyClient(options, clock, spawn: () -> child, spawnTcp: _ -> child,
                connectTcp: (_, _, _) -> connect.Task, stderrEcho: (_, _) -> ValueTask.CompletedTask,
                notify: (method, parameters) -> {
                    let notice = ObjectValue(writer -> {
                        writer.WriteString("method", method)
                        writer.WritePropertyName("params")
                        if let value = parameters { value.WriteTo(writer) }
                        else { writer.WriteNullValue() }
                    })
                    if !notices.Writer.TryWrite(notice) {
                        throw InvalidOperationException("notification channel is closed")
                    }
                })
        } else {
            client = GalaxyClient(options)
        }
        return Task.FromResult(JsonElement())
    }

    private func Errors(errors IReadOnlyList[Exception]) JsonElement {
        using let buffer = MemoryStream()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartArray()
        for error in errors { writer.WriteStringValue(error.Message) }
        writer.WriteEndArray()
        writer.Flush()
        return JsonElement.Parse(buffer.ToArray())
    }

    shared {
        internal func ObjectValue(fields Action[Utf8JsonWriter]) JsonElement {
            using let buffer = MemoryStream()
            using let writer = Utf8JsonWriter(buffer)
            writer.WriteStartObject()
            fields.Invoke(writer)
            writer.WriteEndObject()
            writer.Flush()
            return JsonElement.Parse(buffer.ToArray())
        }
    }

    private func TeardownAsync(args JsonElement, token CancellationToken) Task[JsonElement] {
        let probe = TeardownProbe(token)
        return FinishProbeAsync(probe.ObserveAsync(token), probe)
    }

    private async func FinishProbeAsync(observation Task[JsonElement], probe TeardownProbe) Task[JsonElement] {
        var outcome JsonElement
        var failure ExceptionDispatchInfo? = nil
        try {
            outcome = await observation.ConfigureAwait(false)
        } catch (e Exception) {
            outcome = JsonElement()
            failure = ExceptionDispatchInfo.Capture(e)
        }
        await probe.DisposeAsync().ConfigureAwait(false)
        failure?.Throw()
        return outcome
    }

    public async func DisposeAsync() ValueTask {
        if let sdk = client { await sdk.ForceStopAsync() }
        peer?.Dispose()
    }
}

internal class TeardownProbe : IAsyncDisposable {
    private let inbound Pipe = Pipe()
    private let outbound Pipe = Pipe(PipeOptions(pauseWriterThreshold: 1, resumeWriterThreshold: 1, useSynchronizationContext: false))
    private let stop CancellationTokenSource
    private let requests SdkRpcRequests
    private let running Task
    private let writing Task?
    private var first Task[JsonElement]?
    private var second Task[JsonElement]?

    internal init(token CancellationToken) {
        stop = CancellationTokenSource.CreateLinkedTokenSource(token)
        requests = SdkRpcRequests(SdkJsonTransport(inbound.Reader, outbound.Writer, FramingKind.Ndjson))
        running = requests.RunAsync(stop.Token)
        writing = requests.WriterCompletion
    }

    internal async func ObserveAsync(token CancellationToken) Task[JsonElement] {
        first = requests.CallAsync("ping", nil, token)
        let frame = await FramingSelector.Create(FramingKind.Ndjson, outbound.Reader).ReadNextAsync(token).ConfigureAwait(false)
        if !(frame is Frame) { throw IOException("expected a pending request on the wire") }
        second = requests.CallAsync("another", nil, token)
        // Keep the second flush backpressured as teardown suppresses writes.
        let blocked = await outbound.Reader.ReadAsync(token).ConfigureAwait(false)
        let empty = blocked.Buffer.IsEmpty
        outbound.Reader.AdvanceTo(blocked.Buffer.Start)
        if empty { throw IOException("expected a write in progress") }
        requests.SuppressWrites()
        await writing!!.ConfigureAwait(false)
        let pendingUntilDisposal = !first!!.IsCompleted && !second!!.IsCompleted && !requests.Termination.IsCompleted
        await stop.CancelAsync().ConfigureAwait(false)
        let firstError = await PendingFailureAsync(first!!).ConfigureAwait(false)
        let secondError = await PendingFailureAsync(second!!).ConfigureAwait(false)
        return SdkWire.ObjectValue(writer -> {
            writer.WriteBoolean("pendingUntilDisposal", pendingUntilDisposal)
            writer.WriteStartArray("pendingFailures")
            writer.WriteStringValue(firstError)
            writer.WriteStringValue(secondError)
            writer.WriteEndArray()
        })
    }

    private async func PendingFailureAsync(call Task[JsonElement]) Task[string?] {
        try { let _ = await call.ConfigureAwait(false) }
        catch (e GalaxyProtocolException) { return e.Message }
        return nil
    }

    public async func DisposeAsync() ValueTask {
        await stop.CancelAsync().ConfigureAwait(false)
        await running.ConfigureAwait(false)
        let _ = first?.Exception
        let _ = second?.Exception
        await inbound.Writer.CompleteAsync().ConfigureAwait(false)
        await outbound.Reader.CompleteAsync().ConfigureAwait(false)
        await inbound.Reader.CompleteAsync().ConfigureAwait(false)
        await outbound.Writer.CompleteAsync().ConfigureAwait(false)
        stop.Dispose()
    }
}

internal class WireDeadline : TimeProvider {
    private let manual ManualTimeProvider = ManualTimeProvider()
    private let armed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private let duration TimeSpan

    internal init(milliseconds int32) { duration = TimeSpan.FromMilliseconds(milliseconds) }
    public override prop TimestampFrequency int64 -> manual.TimestampFrequency
    public override func GetTimestamp() int64 -> manual.GetTimestamp()
    public override func GetUtcNow() DateTimeOffset -> manual.GetUtcNow()

    public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
        let timer = manual.CreateTimer(callback, state, dueTime, period)
        if dueTime == duration { let _ = armed.TrySetResult() }
        return timer
    }

    internal async func FireAsync(token CancellationToken) Task {
        await armed.Task.WaitAsync(token)
        manual.Advance(duration)
    }
}

internal class WireChild : ISdkStdioChild {
    private let inbound Pipe = Pipe()
    private let outbound Pipe = Pipe()
    private let wire SdkJsonTransport
    private let exited TaskCompletionSource[int32] = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
    private let watching TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var signal SdkChildExitSignal?
    private var stderr Stream?
    private let stdoutTail WireDiagnostic?
    private let stderrTail WireDiagnostic
    private var disposed int32
    private var exitCode int32 = int32.MinValue

    public prop Input Stream { get; }
    public prop Output Stream { get; }

    internal init(stdout string?, diagnostic string) {
        Input = outbound.Writer.AsStream()
        stdoutTail = stdout == nil ? nil : WireDiagnostic(stdout)
        Output = stdoutTail ?? inbound.Reader.AsStream()
        stderrTail = WireDiagnostic(diagnostic)
        stderr = stderrTail
        wire = SdkJsonTransport(outbound.Reader, inbound.Writer, FramingKind.Ndjson)
    }

    internal async func DrainDiagnosticsAsync(token CancellationToken) Task {
        if let stdout = stdoutTail { await stdout.Drained.Task.WaitAsync(token).ConfigureAwait(false) }
        await stderrTail.Drained.Task.WaitAsync(token).ConfigureAwait(false)
    }

    public func TakeError() Stream -> Interlocked.Exchange(ref stderr, nil) ?? throw InvalidOperationException()
    public func WatchExit(observer SdkChildExitSignal? = nil) Task[int32] {
        Volatile.Write(ref signal, observer)
        if TryGetExitCode() != nil { observer?.Record() }
        let _ = watching.TrySetResult()
        return exited.Task
    }

    internal async func ExitAsync(code int32, token CancellationToken) Task {
        await watching.Task.WaitAsync(token).ConfigureAwait(false)
        Exit(code)
    }

    public func TryGetExitCode() int32? {
        let code = Volatile.Read(in exitCode)
        return code == int32.MinValue ? nil : code
    }
    public func Kill(force bool) -> Exit(0)
    private func Exit(code int32) {
        if Interlocked.CompareExchange(ref exitCode, code, int32.MinValue) != int32.MinValue { return }
        Volatile.Read(in signal)?.Record()
        let _ = exited.TrySetResult(code)
        inbound.Writer.Complete()
    }

    internal async func ReadAsync(token CancellationToken) Task[JsonElement] {
        return await wire.ReadAsync(token) ?? throw EndOfStreamException("scripted SDK peer reached EOF")
    }

    internal async func WriteAsync(body string, token CancellationToken) Task[JsonElement] {
        let _ = await wire.WriteJsonAsync(Encoding.UTF8.GetBytes(body), token)
        return JsonElement()
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 { return }
        Input.Dispose()
        Output.Dispose()
        stderr?.Dispose()
        inbound.Writer.Complete()
        outbound.Reader.Complete()
    }
}

internal class WireDiagnostic : MemoryStream {
    internal let Drained TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

    internal init(text string) : base(Encoding.UTF8.GetBytes(text)) {}

    public override func ReadAsync(buffer []uint8, offset int32, count int32, token CancellationToken) Task[int32] {
        token.ThrowIfCancellationRequested()
        let length = Read(buffer, offset, count)
        if length == 0 { let _ = Drained.TrySetResult() }
        return Task.FromResult(length)
    }
}
