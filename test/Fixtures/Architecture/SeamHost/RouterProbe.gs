package SeamHost

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Linq
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class RouterProbe {
    private const InternalMethod string = "session.mcp.reloadWithConfig"
    private const OwnerMethod string = "session.ui.handleHumanAskUser"
    private const DirectMethod string = "session.mcp.getAgentTools"

    internal async func RunAsync() Task {
        let productionProcess = RuntimeHost.Process
        using let production = productionProcess.OpenEngine(LaunchConfiguration())
        Check(object.ReferenceEquals(productionProcess.FindServer(production.ServerId), production),
            "production registrations validate against the generated router table")
        CheckCanonicalCore()

        let empty = []NativeContractRoute{}
        let server = []NativeContractRoute{Route("secrets.get", "server", "secrets")}
        Reject(empty, registry -> registry.RegisterServer("typo", NoParams), "Unknown native handler 'typo'")
        Reject(server, _ -> {}, "Missing required method 'secrets.get'")
        Reject(server, registry -> registry.RegisterSession("secrets.get", Echo), "scope mismatch")
        Reject(empty, registry -> registry.RegisterServer(DirectMethod, NoParams), "scope mismatch")
        Reject([]NativeContractRoute{Route(DirectMethod, "session", "session.mcp")}, _ -> {}, "cannot appear in the wire contract")

        let contract = []NativeContractRoute{
            Route(InternalMethod, "session", "session.mcp", visibility: "internal"),
            Route(OwnerMethod, "session", "session.ui", visibility: "internal", ownerOnly: true),
            Route("session.local", "session", "session"),
            Route("tools.invoke", "clientSession", "tools"),
            Route("host.invoke", "clientGlobal", "host"),
            Route("secrets.get", "server", "secrets", hasParams: false),
            Route("secrets.set", "server", "secrets"),
            Route("ping", "server", "core", hasParams: false),
            Route("status.get", "server", "core", engineHandled: true),
            Route("$/cancelRequest", "server", "core", engineHandled: true)
        }
        let calls = Counter()
        let process = Process(registry -> {
            Register(registry, calls)
            registry.DeclareLeafProvided("server", "secrets.set")
        })
        let flags = Dictionary[string, bool]{["GITHUB_COPILOT_PROVIDER"] = true}
        using let engine = process.OpenEngine(LaunchConfiguration(), flagSettings: flags, contract: contract)
        var registrations NativeHandlerRegistry? = nil
        let completeProcess = Process(registry -> {
            Register(registry, Counter())
            registry.RegisterServer("secrets.set", (_, _) -> Task.FromResult(JsonElement.Parse("null")))
            registrations = registry
        })
        using let complete = completeProcess.OpenEngine(LaunchConfiguration(), contract: contract)
        registrations!!.RegisterEngineHandled("server", "status.get")
        Check(!engine.Features.Contains("secrets") && complete.Features.Contains("secrets") &&
            !complete.Features.Contains("core"), "feature discovery must require all leaves and canonical core")

        using let owner = engine.OpenConnection(authenticated: true)
        using let other = engine.OpenConnection(authenticated: true)
        using let anonymous = engine.OpenConnection()
        using let extension = engine.OpenConnection(authenticated: true, extension: true)
        let direct = engine.OpenDirectConnection()
        Check(direct.ConnectionId == 0U && object.ReferenceEquals(direct, engine.OpenDirectConnection()),
            "one direct connection uses the reserved id")
        Check(Empty(owner.Registry) && Empty(direct.Registry) && !object.ReferenceEquals(owner.Registry, other.Registry),
            "registration maps start empty and belong to one connection")
        using let caller = CancellationTokenSource()
        using let session = engine.OpenSession(caller.Token, owner: owner, mirroredState: JsonElement.Parse("41"))
        Check(session.FeatureFlags.Snapshot().IsEnabled("GITHUB_COPILOT_PROVIDER"),
            "a routed session inherits the engine provider gates")
        using let cancelledSession = engine.OpenSession(CancellationToken(true), owner: owner)
        using let anonymousSession = engine.OpenSession(CancellationToken.None, owner: anonymous)
        using let extensionSession = engine.OpenSession(CancellationToken.None, owner: extension)
        using let directSession = engine.OpenSession(CancellationToken.None, owner: direct)
        using let local = engine.OpenSession(CancellationToken.None, owner: owner, mirroredState: JsonElement.Parse("41"),
            localContext: LocalSessionContext("/state", SessionPathStyle.Posix))
        using let attached = other.AttachSession(session, borrowed: true)
        let args = JsonElement.Parse("7")
        let duplex = DuplexProbe(owner)
        let transport = await duplex.SendRequestAsync(InternalMethod, session, JsonElement.Parse("{\"sessionId\":\"probe\"}")).ConfigureAwait(false)
        let inProcess = await Reply(direct.Dispatch(InternalMethod, args, session, CancellationToken.None)).ConfigureAwait(false)
        Check(transport.GetInt32() == 1 && inProcess.GetInt32() == 2, "both front doors call the same registered handler")
        let directReply = await Reply(direct.Dispatch(DirectMethod, args, local, CancellationToken.None)).ConfigureAwait(false)
        Check(directReply.GetInt32() == 7, "the native-only method routes on the direct connection")
        Missing(owner, DirectMethod, local)
        Missing(direct, DirectMethod, session)
        Missing(other, OwnerMethod, session)
        Missing(anonymous, OwnerMethod, anonymousSession)
        Missing(extension, OwnerMethod, extensionSession)
        Missing(direct, OwnerMethod, session)
        Missing(direct, OwnerMethod, directSession)
        Missing(owner, OwnerMethod, cancelledSession)
        let ownerReply = await Reply(owner.Dispatch(OwnerMethod, args, session, CancellationToken.None)).ConfigureAwait(false)
        Check(ownerReply.GetInt32() == 7, "the authenticated owner reaches the internal owner-only handler")
        owner.DetachSession(session)
        Missing(owner, OwnerMethod, session)
        using let borrowed = owner.AttachSession(session, borrowed: true)
        Missing(owner, OwnerMethod, session)
        attached.Dispose()
        using let resumed = other.AttachSession(session)
        let resumedReply = await Reply(other.Dispatch(OwnerMethod, args, session, CancellationToken.None)).ConfigureAwait(false)
        Check(resumedReply.GetInt32() == 7, "an authenticated owning attachment can route after resume")
        using let completeConnection = complete.OpenConnection(authenticated: true)
        using let completeSession = complete.OpenSession(CancellationToken.None)
        Missing(completeConnection, "status.get", completeSession)
        Missing(owner, "session.local", session)
        let localReply = await Reply(owner.Dispatch("session.local", args, local, CancellationToken.None)).ConfigureAwait(false)
        Check(localReply.GetInt32() == 7, "context handler receives the local path and mirrored state")
        let noParams = await Reply(owner.Dispatch("secrets.get", args, nil, CancellationToken.None)).ConfigureAwait(false)
        Check(noParams.GetInt32() == 7, "a public parameterless method ignores the supplied params")
        for callback in []string{"tools.invoke", "host.invoke"} {
            await duplex.CheckUnknownAsync(callback, session).ConfigureAwait(false)
            await duplex.SendCallbackAsync(callback).ConfigureAwait(false)
        }
        let cancel = owner.Dispatch("$/cancelRequest", args, nil, CancellationToken.None)
        Check(cancel is NativeEngine engineCall && engineCall.Route.WireName == "$/cancelRequest",
            "engine handling is distinct from native invocation")
        caller.Cancel()
        Missing(other, OwnerMethod, session)
        Console.WriteLine("native router passed")
    }

    private func CheckCanonicalCore() {
        Check(CoreFeatures().SequenceEqual([]string{"core"}), "complete canonical core with outbound cancellation")
        Check(CoreFeatures(omitOutboundCancel: true).Count == 0, "core requires cancellation in both directions")
        for method in []string{"session.event", "session.lifecycle", "session.resyncRequired"} {
            Check(CoreFeatures(ordinaryNotification: method).Count == 0, "core requires engine notification: $method")
        }
        Check(CoreFeatures(unlinkedNotification: "session.event").Count == 0,
            "an engine declaration without a registration does not complete core")
    }

    private func CoreFeatures(omitOutboundCancel bool = false, ordinaryNotification string? = nil,
                              unlinkedNotification string? = nil) IReadOnlyList[string] {
        let rows = List[NativeContractRoute]()
        let process = Process(registry -> {
            for (inbound, method) in NativeRouterTable.RequiredCore {
                if inbound {
                    if method == "$/cancelRequest" {
                        rows.Add(Route(method, "server", "core", engineHandled: true))
                        registry.RegisterEngineHandled("server", method)
                    } else {
                        rows.Add(Route(method, "server", "core", hasParams: false))
                        registry.RegisterServer(method, NoParams)
                    }
                } else if method != "$/cancelRequest" || !omitOutboundCancel {
                    let methodScope = if method is "session.event" or "session.resyncRequired" { "clientSession" } else { "clientGlobal" }
                    let engineHandled = method != "$/cancelRequest" && method != ordinaryNotification
                    rows.Add(Route(method, methodScope, "core", engineHandled: engineHandled))
                    if !engineHandled {
                        registry.RegisterOutbound(methodScope, method)
                    } else if method != unlinkedNotification {
                        registry.RegisterEngineHandled(methodScope, method)
                    }
                }
            }
        })
        using let engine = process.OpenEngine(LaunchConfiguration(), contract: rows)
        return engine.Features
    }

    private func Register(registry NativeHandlerRegistry, calls Counter) {
        registry.RegisterSession(InternalMethod, calls.Next)
        registry.RegisterSession(OwnerMethod, Echo)
        registry.RegisterSessionWithContext(DirectMethod, LocalEcho)
        registry.RegisterSessionWithContext("session.local", LocalEcho)
        registry.RegisterOutbound("clientSession", "tools.invoke")
        registry.RegisterOutbound("clientGlobal", "host.invoke")
        registry.RegisterServer("secrets.get", NoParams)
        registry.RegisterServer("ping", NoParams)
        registry.RegisterEngineHandled("server", "$/cancelRequest")
    }

    private func Route(name string, methodScope string, feature string, visibility string = "public",
                       ownerOnly bool = false, hasParams bool = true, engineHandled bool = false) NativeContractRoute ->
        NativeContractRoute(name, methodScope, name, hasParams, nil, ContractAccess(false, false, ownerOnly),
            if feature == "core" { "stable" } else { "experimental" }, feature, visibility, engineHandled)

    private func Process(register Action[NativeHandlerRegistry]) ProcessScope {
        let hooks = SeamRegistry()
        let provider = Hooks(register)
        hooks.SessionConstruction.Register(provider)
        hooks.SessionControl.Register(provider)
        hooks.NativeSessionExecution.Register(provider)
        hooks.MethodInvocation.Register(provider)
        hooks.LifecycleProvider.Register(provider)
        hooks.NativeHandlerRegistrars.Register(provider)
        hooks.Build()
        return ProcessScope(hooks)
    }

    private func Reject(contract []NativeContractRoute, register Action[NativeHandlerRegistry], message string) {
        try {
            using let engine = Process(register).OpenEngine(LaunchConfiguration(), contract: contract)
        } catch (error InvalidOperationException) {
            Check(error.Message.Contains(message, StringComparison.Ordinal), error.Message)
            return
        }
        throw InvalidOperationException("Engine creation did not reject: $message")
    }

    private func Empty(registry ConnectionRegistry) bool ->
        registry.ExternalTools.Count == 0 && registry.Commands.Count == 0 && registry.Workflows.Count == 0 &&
        registry.Providers.Count == 0 && registry.CallbackFlags.Count == 0 && registry.PendingCallbackOwnership.Count == 0

    private func Missing(connection ConnectionScope, method string, session SessionScope) {
        let dispatch = connection.Dispatch(method, default(JsonElement), session, CancellationToken.None)
        Check(dispatch is NativeUnknown unknown && unknown.Code == -32601, method)
    }

    internal func Reply(dispatch NativeDispatch) Task[JsonElement] {
        if dispatch is NativeResult result {
            return result.Response
        }
        throw InvalidOperationException("Expected a native handler")
    }

    internal func Check(ok bool, message string) {
        if !ok {
            throw InvalidOperationException(message)
        }
    }

    private func Echo(_ JsonElement, args JsonElement, _ CancellationToken) Task[JsonElement] -> Task.FromResult(args)

    private func LocalEcho(state JsonElement, context LocalSessionContext, args JsonElement, _ CancellationToken) Task[JsonElement] {
        Check(state.GetInt32() == 41 && context.StatePath == "/state" && context.PathStyle == SessionPathStyle.Posix,
            "local context and mirrored state travel together")
        return Task.FromResult(args)
    }

    private func NoParams(args JsonElement, _ CancellationToken) Task[JsonElement] {
        Check(args.ValueKind == JsonValueKind.Undefined, "parameterless route supplied arguments")
        return Task.FromResult(JsonElement.Parse("7"))
    }

    private class Counter {
        private var value int32 = 0

        internal func Next(state JsonElement, _ JsonElement, _ CancellationToken) Task[JsonElement] {
            Check(state.GetInt32() == 41, "mirrored state missing")
            value += 1
            return Task.FromResult(JsonElement.Parse(value.ToString(System.Globalization.CultureInfo.InvariantCulture)))
        }
    }

    private class Hooks : ISessionConstruction, ISessionControl, INativeSessionExecution, IMethodInvocation,
                          ILifecycleProvider, INativeHandlerRegistrar {
        private let register Action[NativeHandlerRegistry]
        internal init(register Action[NativeHandlerRegistry]) { this.register = register }
        public prop FeatureId string -> "probe"
        public func RegisterNativeHandlers(registry NativeHandlerRegistry) -> register(registry)
    }
}

// Model both directions with the production byte sink and classifier, without a request pipeline.
internal class DuplexProbe {
    private let connection ConnectionScope
    private var toRuntime ReadOnlyMemory[uint8]
    private var toClient ReadOnlyMemory[uint8]
    private let clientWriter InProcessFrameSink
    private let runtimeWriter InProcessFrameSink

    internal init(connection ConnectionScope) {
        this.connection = connection
        clientWriter = InProcessFrameSink(frame -> { toRuntime = frame })
        runtimeWriter = InProcessFrameSink(frame -> { toClient = frame })
    }

    internal async func SendRequestAsync(method string, session SessionScope, args JsonElement) Task[JsonElement] {
        let dispatch = await IncomingAsync(method, session, args.GetRawText()).ConfigureAwait(false)
        let reply = await RouterProbe.Reply(dispatch).ConfigureAwait(false)
        let body = "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":${reply.GetRawText()}}"
        await runtimeWriter.WriteFrameAsync(Utf8(body), CancellationToken.None).ConfigureAwait(false)
        if JsonRpcClassifier.Classify(toClient, id -> id.TryGetPositiveInt64(out let value) && value == 1L) is Response response {
            using let received = response.Message
            return received.Body.GetProperty("result").Clone()
        }
        throw InvalidOperationException("Expected response frame")
    }

    internal async func CheckUnknownAsync(method string, session SessionScope) Task {
        let dispatch = await IncomingAsync(method, session, "{}").ConfigureAwait(false)
        RouterProbe.Check(dispatch is NativeUnknown unknown && unknown.Code == -32601, "callback method must not route inbound: $method")
    }

    internal async func SendCallbackAsync(method string) Task {
        let callback = connection.Engine.Router.FindOutbound(method)
        RouterProbe.Check(callback != nil && !callback.IsInbound, "missing outbound registration: $method")
        await runtimeWriter.WriteFrameAsync(Request(callback!!.WireName, "{}"), CancellationToken.None).ConfigureAwait(false)
        if JsonRpcClassifier.Classify(toClient) is Request request {
            using let received = request.Message
            RouterProbe.Check(request.Method == method, "outbound method changed")
            return
        }
        throw InvalidOperationException("Expected callback request")
    }

    private async func IncomingAsync(method string, session SessionScope, args string) Task[NativeDispatch] {
        await clientWriter.WriteFrameAsync(Request(method, args), CancellationToken.None).ConfigureAwait(false)
        if JsonRpcClassifier.Classify(toRuntime) is Request request {
            using let received = request.Message
            return connection.Dispatch(request.Method, received.Parameters?.Clone() ?? default(JsonElement), session, CancellationToken.None)
        }
        throw InvalidOperationException("Expected request frame")
    }

    private func Request(method string, args string) ReadOnlyMemory[uint8] ->
        Utf8("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$method\",\"params\":$args}")

    private func Utf8(value string) ReadOnlyMemory[uint8] -> ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(value))
}
