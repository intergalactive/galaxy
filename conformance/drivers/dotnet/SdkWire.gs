package Galaxy.Conformance.Dotnet

import Galaxy.Base.Protocol
import Galaxy.Base.Time
import Galaxy.Conformance
import Galaxy.Contracts
import Galaxy.Sdk
import Microsoft.Extensions.AI
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.IO
import System.IO.Pipelines
import System.Linq
import System.Text
import System.Text.Json
import System.Text.Json.Serialization
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal class SdkWire(stdio StdioRuntimeWire) : IAsyncDisposable {
    private let notices Channel[JsonElement] = Channel.CreateUnbounded[JsonElement]()
    private let sessions ConcurrentDictionary[string, GalaxySession] = ConcurrentDictionary[string, GalaxySession](StringComparer.Ordinal)
    private var client GalaxyClient?
    private var peer WireChild?
    private var deadline WireDeadline?

    internal func Register(driver DriverShell) {
        driver.Errors.Register[GalaxyClientOptionsException]("optionsError", nil, error -> error.Problems.ToArray())
        driver.Errors.Register[GalaxyStartupException]("startupFailed")
        driver.Errors.Register[GalaxyRpcException]("rpcError", error -> error.Code, nil)
        driver.Errors.Register[GalaxyProtocolException]("disconnected")
        driver.Errors.Register[GalaxyRunAbortedException]("aborted")
        driver.Errors.Register[StructuredOutputException]("structuredOutput", nil, error -> error.Problems.ToArray())
        driver.Errors.Register[SessionDisconnectedException]("disconnected")
        driver.Ops.Register("client.new", (args, token) -> NewAsync(driver, args, token))
        driver.Ops.Register("client.createSession", (args, token) -> CreateSessionAsync(driver, args, token))
        driver.Ops.Register("defineTool", (args, _) -> Task.FromResult(SdkToolDeclarations.Describe(DefineTool(driver, args))))
        driver.Ops.Register("session.setTools", async (args, token) -> {
            let session = sessions.GetValueOrDefault(SuiteJson.Text(args, "session")) ??
                throw InvalidOperationException("unknown session alias")
            await session.SetToolsAsync(Tools(driver, args.GetProperty("tools")) ?? List[AIFunctionDeclaration](), token)
                .ConfigureAwait(false)
            return JsonElement()
        })
        driver.Ops.Register("session.sendAndWait", SendAndWaitAsync)
        driver.Ops.Register("client.start", async (_, token) -> {
            await Client().StartAsync(token)
            return JsonElement()
        })
        driver.Ops.Register("client.forceStop", async (_, token) -> {
            await Client().ForceStopAsync(token)
            return JsonElement()
        })
        driver.Ops.Register("client.stop", async (_, _) -> Errors(await Client().StopAsync()))
        driver.Ops.Register("rpc", (args, token) ->
            if stdio.IsOpen { stdio.CallAsync(args, token) }
            else { Client().CallAsync(SuiteJson.Text(args, "method"), args.GetProperty("params"), token) })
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

    private func NewAsync(driver DriverShell, args JsonElement, token CancellationToken) Task[JsonElement] {
        if client != nil { throw InvalidOperationException("client already created") }
        let fixture = if args.TryGetProperty("fixture", out let kind) { kind.GetString() } else { nil }
        let data = SuiteJson.Text(args, "dataDirectory")
        let options = GalaxyClientOptions{DataDirectory: data}
        options.OnInstallationConfirmation = Bind(driver, args, "onInstallationConfirmation")
        if args.TryGetProperty("experimental", out let experimental) { options.Experimental = experimental.GetBoolean() }
        if args.TryGetProperty("sessionIdleTimeoutSeconds", out let idle) { options.SessionIdleTimeoutSeconds = idle.GetInt32() }
        if args.TryGetProperty("runtimeMemoryLimitBytes", out let memory) { options.RuntimeMemoryLimitBytes = memory.GetInt64() }
        if fixture == "launch-refusal" {
            let executable = OperatingSystem.IsWindows() ? "galaxy-runtime.exe" : "galaxy-runtime"
            options.Connection = RuntimeConnection.ForTcp(port: 0, path: Path.Combine(AppContext.BaseDirectory, executable),
                args: []string{"--host=localhost"})
            client = GalaxyClient(options)
        } else if fixture == "readiness" || fixture == "connect" || fixture == "exit" || fixture == "stdio" {
            let tcp = fixture != "stdio"
            let readiness = fixture == "readiness" ? SuiteJson.Text(args, "stdout") :
                (fixture == "connect" ? "Runtime listening on port 1234\n" : nil)
            let diagnostic = args.TryGetProperty("stderr", out let stderr) ? stderr.GetString()!! : ""
            let padding = args.TryGetProperty("diagnosticPadding", out let pad) ? pad.GetInt32() : 0
            let child = WireChild(readiness == nil ? nil : PadDiagnostic(readiness, padding, 'o'),
                PadDiagnostic(diagnostic, padding, 'e'),
                args.TryGetProperty("blockTeardownWrite", out let block) && block.GetBoolean())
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
            if args.TryGetProperty("defaultAvailableTools", out let tools) {
                options.DefaultAvailableTools = tools.EnumerateArray().Select(tool -> tool.GetString()!!).ToArray()
            }
            let defaults = args.Deserialize(RpcJsonContext.Default.SessionCreateParams)!!
            options.Providers = defaults.Providers
            options.Models = defaults.Models
            if args.TryGetProperty("connection", out let connection) && connection.TryGetProperty("path", out _) {
                let launch = WireConnection(args)
                options.Connection = RuntimeConnection.ForStdio(path: launch.Path, args: launch.Args)
            }
            if args.TryGetProperty("testing", out let testing) {
                options.Testing = testing.Deserialize(DriverSessionJsonContext.Default.GalaxyTestingOptions)
            }
            if args.TryGetProperty("runtimeEvents", out let runtimeEvents) && runtimeEvents.GetBoolean() {
                client = GalaxyClient(options, TimeProvider.System, notify: driver.EnqueueReplayDecision,
                    observeSessionEvent: driver.EnqueueSessionEvent)
            } else {
                client = GalaxyClient(options)
            }
        }
        return Task.FromResult(JsonElement())
    }

    private async func CreateSessionAsync(driver DriverShell, args JsonElement, token CancellationToken) Task[JsonElement] {
        let sdk = Client()
        let alias = SuiteJson.Text(args, "as")
        let supplied = args.TryGetProperty("config", out let config) ? config : args
        let options = SessionOptions(supplied)
        if supplied.TryGetProperty("tools", out let tools) { options.Tools = Tools(driver, tools) }
        options.OnUserInputRequest = Bind(driver, supplied, "onUserInputRequest")
        let session = await sdk.CreateSessionAsync(options, token).ConfigureAwait(false)
        sessions[alias] = session
        return ObjectValue(writer -> {
            writer.WriteString("sessionId", session.Id)
            if let directory = session.SessionDirectory { writer.WriteString("sessionDirectory", directory) }
        })
    }

    private async func SendAndWaitAsync(args JsonElement, token CancellationToken) Task[JsonElement] {
        let session = sessions.GetValueOrDefault(SuiteJson.Text(args, "session")) ??
            throw InvalidOperationException("unknown session alias")
        let timeout = if args.TryGetProperty("timeoutMs", out let ms) { TimeSpan.FromMilliseconds(ms.GetInt32()) } else { nil as TimeSpan? }
        let reply = await session.SendAndWaitAsync(SuiteJson.Text(args, "prompt"), timeout, token).ConfigureAwait(false)
        return ObjectValue(writer -> {
            writer.WritePropertyName("response")
            if let message = reply {
                writer.WriteStartObject()
                writer.WriteString("type", "assistant.message")
                writer.WriteString("content", message.Data.Content)
                writer.WriteEndObject()
            } else { writer.WriteNullValue() }
        })
    }

    private func Bind(driver DriverShell, options JsonElement, name string) Func[JsonElement?, CancellationToken, Task[JsonElement]]? {
        if !options.TryGetProperty(name, out let behavior) { return nil }
        let interpreter = driver.Bind(name, behavior)
        return async (args, token) -> (await interpreter.InvokeAsync(args ?? SuiteJson.Parse("{}"), token).ConfigureAwait(false)).Value
    }

    private func Tools(driver DriverShell, entries JsonElement) List[AIFunctionDeclaration]? {
        if entries.ValueKind == JsonValueKind.Null { return nil }
        let tools = List[AIFunctionDeclaration]()
        for entry in entries.EnumerateArray() { tools.Add(DefineTool(driver, entry)) }
        return tools
    }

    // A tool with a handler behavior becomes an SDK-invoked AIFunction; one without is declaration-only.
    private func DefineTool(driver DriverShell, entry JsonElement) AIFunctionDeclaration {
        let name = SuiteJson.Text(entry, "name")
        let description = if entry.TryGetProperty("description", out let text) && text.ValueKind == JsonValueKind.String {
            text.GetString()
        } else { nil }
        let schema = if entry.TryGetProperty("parameters", out let parameters) { parameters.Clone() } else { default(JsonElement) }
        let flags = ToolFlags(entry)
        if !entry.TryGetProperty("handler", out let behavior) {
            return DriverToolDeclaration(name, description ?? "",
                if schema.ValueKind == JsonValueKind.Undefined { SuiteJson.Parse("{\"type\":\"object\"}") } else { schema }, flags)
        }
        let interpreter = driver.Bind(name, behavior)
        let handler Func[ToolInvocation, CancellationToken, Task[object?]] = async (invocation, token) ->
            (await interpreter.InvokeAsync(invocation.Arguments, token).ConfigureAwait(false)).Value as object
        let function = GalaxyTool.DefineTool(handler, GalaxyToolOptions{Name: name, Description: description},
            AIFunctionFactoryOptions{AdditionalProperties: flags})
        return if schema.ValueKind == JsonValueKind.Undefined { function } else { DriverToolFunction(function, schema) }
    }

    private func ToolFlags(entry JsonElement) Dictionary[string, object?] {
        let flags = Dictionary[string, object?](StringComparer.Ordinal)
        for (wire, key) in [](string, string){
            ("overridesBuiltInTool", GalaxyTool.OverrideKey), ("skipPermission", GalaxyTool.SkipPermissionKey),
            ("isTerminal", GalaxyTool.TerminalKey), ("idempotent", GalaxyTool.IdempotentKey), ("defer", GalaxyTool.DeferKey),
            ("metadata", GalaxyTool.MetadataKey), ("namespace", GalaxyTool.NamespaceKey), ("title", GalaxyTool.TitleKey)
        } {
            if entry.TryGetProperty(wire, out let value) { flags[key] = value.Clone() }
        }
        return flags
    }

    private func SessionOptions(supplied JsonElement) SessionConfig {
        let wire = supplied.Deserialize(RpcJsonContext.Default.SessionCreateParams) ??
            throw InvalidDataException("Expected a session configuration object.")
        let result = SessionConfig{
            Model: wire.Model, SessionId: wire.SessionId.Value,
            AvailableTools: wire.AvailableTools, ExcludedTools: wire.ExcludedTools,
            WorkingDirectory: wire.WorkingDirectory, Streaming: wire.Streaming,
            Providers: wire.Providers, Models: wire.Models, EnableConfigDiscovery: wire.EnableConfigDiscovery,
            EnableEnvironmentContext: wire.EnableEnvironmentContext
        }
        if let stream = wire.IncludeSubAgentStreamingEvents { result.IncludeSubAgentStreamingEvents = stream }
        if supplied.TryGetProperty("systemMessage", out let systemMessage) {
            result.SystemMessage = systemMessage.Deserialize(DriverSessionJsonContext.Default.SystemMessageConfig)
        }
        if supplied.TryGetProperty("provider", out let provider) {
            result.Provider = provider.Deserialize(DriverSessionJsonContext.Default.ProviderConfig)
        }
        return result
    }

    private func PadDiagnostic(text string, length int32, fill char) string {
        if length == 0 { return text }
        ArgumentOutOfRangeException.ThrowIfNegative(length)
        ArgumentOutOfRangeException.ThrowIfGreaterThan(length, 32768)
        return StringBuilder().Append("discarded\n").Append(fill, length).Append(text).ToString()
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
        let probe = TeardownProbe(Client(), Peer())
        return probe.ObserveAsync(token)
    }

    public async func DisposeAsync() ValueTask {
        if let sdk = client { await sdk.ForceStopAsync() }
        peer?.Dispose()
    }
}

@JsonSourceGenerationOptions(PropertyNamingPolicy: JsonKnownNamingPolicy.CamelCase, UseStringEnumConverter: true)
@JsonSerializable(typeof(SystemMessageConfig))
@JsonSerializable(typeof(Galaxy.Sdk.ProviderConfig))
@JsonSerializable(typeof(GalaxyTestingOptions))
internal partial class DriverSessionJsonContext : JsonSerializerContext { }

internal sealed class DriverToolFunction(inner AIFunction, schema JsonElement) : DelegatingAIFunction(inner) {
    public override prop JsonSchema JsonElement -> schema
}

internal sealed class DriverToolDeclaration(name string, description string, schema JsonElement,
                                            flags IReadOnlyDictionary[string, object?]) : AIFunctionDeclaration {
    public override prop Name string -> name
    public override prop Description string -> description
    public override prop JsonSchema JsonElement -> schema
    public override prop AdditionalProperties IReadOnlyDictionary[string, object?] -> flags
}

internal class TeardownProbe {
    private let client GalaxyClient
    private let peer WireChild
    private let termination Task
    private let writing Task?
    private var first Task[JsonElement]?
    private var second Task[JsonElement]?

    internal init(client GalaxyClient, peer WireChild) {
        this.client = client
        this.peer = peer
        let rpc = client.ActiveRpc(nil)
        termination = rpc.Termination
        writing = rpc.WriterCompletion
    }

    internal async func ObserveAsync(token CancellationToken) Task[JsonElement] {
        let write = peer.TeardownWrite ?? throw InvalidOperationException("no teardown write gate")
        first = StartRequest("ping", token)
        let _ = await peer.ReadAsync(token).ConfigureAwait(false)
        write.Arm(() -> !termination.IsCompleted)
        second = StartRequest("another", token)
        await write.Entered.Task.WaitAsync(token).ConfigureAwait(false)
        await client.ForceStopAsync(token).ConfigureAwait(false)
        await writing!!.WaitAsync(token).ConfigureAwait(false)
        let cancelledBeforeClose = await write.CancelledBeforeClose.Task.WaitAsync(token).ConfigureAwait(false)
        let firstError = await PendingFailureAsync(first!!).ConfigureAwait(false)
        let secondError = await PendingFailureAsync(second!!).ConfigureAwait(false)
        return SdkWire.ObjectValue(writer -> {
            writer.WriteBoolean("writeCancelledBeforeClose", cancelledBeforeClose)
            writer.WriteStartArray("pendingFailures")
            writer.WriteStringValue(firstError)
            writer.WriteStringValue(secondError)
            writer.WriteEndArray()
        })
    }

    private func StartRequest(method string, token CancellationToken) Task[JsonElement] {
        let request = client.CallAsync(method, nil, token)
        SdkClientConnection.Observe(request)
        return request
    }

    private async func PendingFailureAsync(call Task[JsonElement]) Task[string?] {
        try { let _ = await call.ConfigureAwait(false) }
        catch (e GalaxyProtocolException) { return e.Message }
        return nil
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
    private let exitGate object = Object()
    private let exited TaskCompletionSource[SdkObservedExit] =
        TaskCompletionSource[SdkObservedExit](TaskCreationOptions.RunContinuationsAsynchronously)
    private let watching TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var signal SdkChildExitSignal?
    private var stderr Stream?
    private let stdoutTail WireDiagnostic?
    private let stderrTail WireDiagnostic
    private var disposed int32
    private var observedExit SdkObservedExit?

    public prop Input Stream { get; }
    public prop Output Stream { get; }
    internal let TeardownWrite WireTeardownWrite?

    internal init(stdout string?, diagnostic string, blockTeardownWrite bool) {
        let output = outbound.Writer.AsStream()
        TeardownWrite = blockTeardownWrite ? WireTeardownWrite(output) : nil
        Input = TeardownWrite ?? output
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
    public func WatchExit(observer SdkChildExitSignal? = nil) Task[SdkObservedExit] {
        lock exitGate {
            signal = observer
            if observedExit != nil { observer?.Record() }
        }
        let _ = watching.TrySetResult()
        return exited.Task
    }

    internal async func ExitAsync(code int32, token CancellationToken) Task {
        await watching.Task.WaitAsync(token).ConfigureAwait(false)
        Exit(code)
    }

    public func ProbeExit() SdkObservedExit? {
        lock exitGate { return observedExit }
    }
    public func Kill(force bool) -> Exit(0)
    private func Exit(code int32) {
        lock exitGate {
            if observedExit != nil { return }
            let observed = SdkObservedExit(code)
            signal?.Record()
            observedExit = observed
            let _ = exited.TrySetResult(observed)
        }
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

internal class WireTeardownWrite : Stream {
    private let output Stream
    private var isOpen Func[bool]?
    internal let Entered TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    internal let CancelledBeforeClose TaskCompletionSource[bool] =
        TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)

    internal init(output Stream) { this.output = output }
    internal func Arm(checkOpen Func[bool]) { Volatile.Write(ref isOpen, checkOpen) }
    public override prop CanRead bool -> false
    public override prop CanWrite bool -> true
    public override prop CanSeek bool -> false
    public override prop Length int64 -> throw NotSupportedException()
    public override prop Position int64 { get { throw NotSupportedException() } set { throw NotSupportedException() } }
    public override func Flush() { output.Flush() }
    public override func FlushAsync(token CancellationToken) Task -> output.FlushAsync(token)
    public override func Seek(offset int64, origin SeekOrigin) int64 -> throw NotSupportedException()
    public override func SetLength(value int64) { throw NotSupportedException() }
    public override func Read(buffer []uint8, offset int32, count int32) int32 -> throw NotSupportedException()
    public override func Write(buffer []uint8, offset int32, count int32) { throw NotSupportedException() }
    public override func WriteAsync(buffer ReadOnlyMemory[uint8], token CancellationToken) ValueTask {
        let checkOpen = Volatile.Read(in isOpen)
        return checkOpen == nil ? output.WriteAsync(buffer, token) : ValueTask(FailOnCancellationAsync(checkOpen, token))
    }

    private async func FailOnCancellationAsync(checkOpen Func[bool], token CancellationToken) Task {
        // Sample RPC termination synchronously, before awaiting the scripted write failure.
        using let cancel = token.Register(() -> { let _ = CancelledBeforeClose.TrySetResult(checkOpen.Invoke()) })
        let _ = Entered.TrySetResult()
        let _ = await CancelledBeforeClose.Task.ConfigureAwait(false)
        throw IOException("scripted write failed during SDK teardown")
    }

    protected override func Dispose(disposing bool) {
        if disposing { output.Dispose() }
        base.Dispose(disposing)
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
