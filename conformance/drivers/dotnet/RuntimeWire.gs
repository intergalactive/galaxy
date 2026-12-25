package Galaxy.Conformance.Dotnet

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import Galaxy.Conformance
import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core
import System
import System.IO
import System.IO.Pipelines
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal class RuntimeWire : IAsyncDisposable, IOutboundFrameSink, INativeHandlerRegistrar,
                             ISessionConstruction, ISessionControl, INativeSessionExecution, IMethodInvocation, ILifecycleProvider {
    private let input Pipe = Pipe()
    private let output Channel[JsonElement] = Channel.CreateUnbounded[JsonElement]()
    private let entered TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private let release TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var engine EngineScope?
    private var connection ConnectionScope?
    private var session SessionScope?
    private var transport Task?
    private var effects int32

    public prop FeatureId string -> "conformance-wire"

    internal func Register(driver DriverShell) {
        driver.Ops.Register("wire.open", OpenAsync)
        driver.Ops.Register("wire.send", SendAsync)
        driver.Ops.Register("wire.read", (_, token) -> output.Reader.ReadAsync(token).AsTask())
        driver.Ops.Register("wire.blocked", async (_, token) -> {
            await entered.Task.WaitAsync(token)
            return JsonElement()
        })
        driver.Ops.Register("wire.release", (_, _) -> {
            release.SetResult()
            return Task.FromResult(JsonElement())
        })
    }

    private func OpenAsync(args JsonElement, token CancellationToken) Task[JsonElement] {
        if engine != nil { throw InvalidOperationException("wire already open") }
        let mode = SuiteJson.Text(args, "mode")
        let clock = ManualTimeProvider()
        let launch = LaunchConfiguration(dataDirectory: SuiteJson.Text(args, "dataDirectory"))
        let hooks = RequestPipelineHooks{BeforeHandshakeReply: (request, requestToken) -> {
            if mode != "features" || request.Message.Id.GetInt32() != 1 { return Task.CompletedTask }
            entered.SetResult()
            return release.Task.WaitAsync(requestToken)
        }}
        if mode is "features" or "runtime" {
            engine = RuntimeHost.Process.OpenEngine(launch, clock: clock, requestHooks: hooks)
        } else {
            let seams = SeamRegistry()
            seams.SessionConstruction.Register(this)
            seams.SessionControl.Register(this)
            seams.NativeSessionExecution.Register(this)
            seams.MethodInvocation.Register(this)
            seams.LifecycleProvider.Register(this)
            seams.NativeHandlerRegistrars.Register(this)
            seams.Build()
            let process = ProcessScope(seams)
            engine = process.OpenEngine(launch, clock: clock, requestHooks: hooks, contract: []NativeContractRoute{
                Route("session.send", "session"), Route("fixture.notify", "session"), Route("fixture.hold", "server"),
                Route("fixture.effectCount", "server"), Route("fixture.experimental", "server", stability: "experimental"),
                Route("fixture.local", "server", local: true),
                NativeContractRoute("fixture.field", "server", "fixture.field", true, nil, ContractAccess(false, false, false),
                    "stable", FeatureId, "public", false, []NativeParamRule{NativeParamRule("preview", false, nil, nil, true, nil)})
            })
            session = engine!!.OpenSession(token, publicId: "fixture")
        }
        let kind = if mode == "tcp" { ConnectionTransport.Tcp } else { ConnectionTransport.Stdio }
        let wire = engine!!.OpenConnection(transport: kind)
        connection = wire
        transport = wire.RunFramedAsync(input.Reader, FramingKind.Ndjson, this, clock, () -> {}, CancellationToken.None)
        return Task.FromResult(JsonElement())
    }

    public func RegisterNativeHandlers(registry NativeHandlerRegistry) {
        registry.RegisterSession("session.send", (_, args, _) -> Task.FromResult(args))
        registry.RegisterSession("fixture.notify", (_, args, _) -> {
            RuntimeContext.Dispatch.Current!!.NotifyAfterResponse("session.lifecycle", args.GetProperty("notification"))
            return Task.FromResult(JsonElement.Parse("true"))
        })
        registry.RegisterServer("fixture.hold", async (args, token) -> {
            let committed = args.TryGetProperty("commit", out let value) && value.GetBoolean()
            if committed { let _ = Interlocked.Increment(ref effects) }
            using let cancellation = token.Register(() -> {
                if committed { let _ = release.TrySetResult() }
                else { let _ = release.TrySetCanceled(token) }
            })
            entered.SetResult()
            await release.Task.ConfigureAwait(false)
            return JsonElement.Parse(committed ? "{\"committed\":true}" : "{\"released\":true}")
        })
        registry.RegisterServer("fixture.effectCount", (_, _) -> Task.FromResult(JsonElement.Parse(
            Volatile.Read(in effects).ToString(System.Globalization.CultureInfo.InvariantCulture))))
        for method in []string{"fixture.experimental", "fixture.field", "fixture.local"} {
            registry.RegisterServer(method, (_, _) -> {
                let _ = Interlocked.Increment(ref effects)
                return Task.FromResult(JsonElement.Parse("true"))
            })
        }
    }

    private func Route(method string, routeScope string, local bool = false, stability string = "stable") NativeContractRoute ->
        NativeContractRoute(method, routeScope, method, true, nil, ContractAccess(local, false, false),
            stability, "conformance-wire", "public", false)

    private async func SendAsync(args JsonElement, token CancellationToken) Task[JsonElement] {
        if transport == nil { throw InvalidOperationException("wire is not open") }
        let _ = await input.Writer.WriteAsync(Encoding.UTF8.GetBytes(SuiteJson.Text(args, "body") + "\n"), token)
        return JsonElement()
    }

    public func WriteFrameAsync(frame ReadOnlyMemory[uint8], token CancellationToken) ValueTask ->
        output.Writer.WriteAsync(JsonElement.Parse(frame.Span), token)

    public func FlushAsync(token CancellationToken) ValueTask -> ValueTask.CompletedTask

    public async func DisposeAsync() ValueTask {
        if let opened = engine {
            let _ = release.TrySetResult()
            session?.Dispose()
            connection?.Dispose()
            await input.Writer.CompleteAsync().ConfigureAwait(false)
            if let run = transport { await AwaitShutdownAsync(run).ConfigureAwait(false) }
            await opened.DisposeAsync().ConfigureAwait(false)
        }
    }

    private async func AwaitShutdownAsync(run Task) Task {
        try { await run.ConfigureAwait(false) } catch (OperationCanceledException) {}
    }
}
