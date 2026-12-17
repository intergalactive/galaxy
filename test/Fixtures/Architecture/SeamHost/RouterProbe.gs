package SeamHost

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
import System.Threading.Channels
import System.Threading.Tasks

func Check(ok bool, message string) {
    if !ok {
        throw InvalidOperationException(message)
    }
}

func Route(method string, methodScope string, feature string, visibility string = "public",
           ownerOnly bool = false, handling string = "router", declaresParams bool = true) NativeContractRoute {
    return NativeContractRoute(method, methodScope, declaresParams, nil, NativeRouteAccess(false, false, ownerOnly),
        "experimental", feature, visibility, handling)
}

func ExpectInvalid(contract []NativeContractRoute, handlers NativeHandlerRegistry, message string) {
    try {
        let _ = ProtocolEngine(contract, handlers)
    } catch (e InvalidOperationException) {
        Check(e.Message.Contains(message, StringComparison.Ordinal), e.Message)
        Console.WriteLine(e.Message)
        return
    }
    throw InvalidOperationException("Expected invalid registry: $message")
}

func Reply(value JsonElement) Task[JsonElement] -> Task.FromResult(value)

func CallOverDuplex(connection ProtocolConnection) int32 {
    let requests = Channel.CreateUnbounded[[]uint8]()
    let replies = Channel.CreateUnbounded[int32]()
    Check(requests.Writer.TryWrite(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"catalog\"}")),
        "enqueue in-memory request")
    Check(requests.Reader.TryRead(out let frame), "receive in-memory request")
    let request = cast[Request](JsonRpcClassifier.Classify(ReadOnlyMemory[uint8](frame)))
    using let owned = request.Message
    let dispatch = connection.Dispatch(request.Method, owned.Parameters ?? default(JsonElement), nil, CancellationToken.None)
    Check(dispatch.Response!!.GetAwaiter().GetResult().ValueKind == JsonValueKind.Undefined, "native response")
    Check(replies.Writer.TryWrite(owned.Id.GetInt32()), "enqueue in-memory reply")
    Check(replies.Reader.TryRead(out let id), "receive in-memory reply")
    return id
}

func CheckCanonicalCoreFeature(notificationWithoutEngine string? = nil, registerAsOutbound bool = false) {
    let rows = List[NativeContractRoute]()
    let handlers = NativeHandlerRegistry()
    for method in []string{"ping", "runtime.getSchema", "runtime.shutdown", "models.list", "sessions.open"} {
        rows.Add(Route(method, "server", "core"))
        handlers.RegisterServer(method, (value, _) -> Reply(value))
    }
    for method in []string{
        "connect", "status.get", "session.create", "session.resume", "session.detach", "session.destroy",
        "session.delete", "session.list", "session.getMetadata", "session.getLastId", "session.getMessages", "$/cancelRequest"
    } {
        rows.Add(Route(method, "server", "core", handling: "engine"))
        handlers.RegisterEngineHandled("server", method)
    }
    for method in []string{
        "session.abort", "session.eventLog.read", "session.eventLog.tail", "session.tools.handlePendingToolCall",
        "session.tools.listPendingRequests", "session.permissions.handlePendingPermissionRequest", "session.permissions.pendingRequests"
    } {
        rows.Add(Route(method, "session", "core"))
        handlers.RegisterSession(method, (_, value, _) -> Reply(value))
    }
    for (method, methodScope) in [](string, string){
        ("session.event", "clientSession"), ("session.lifecycle", "clientGlobal"), ("session.resyncRequired", "clientSession")
    } {
        if method == notificationWithoutEngine && registerAsOutbound {
            rows.Add(Route(method, methodScope, "core"))
            handlers.RegisterOutbound(methodScope, method)
        } else {
            rows.Add(Route(method, methodScope, "core", handling: "engine"))
            if method != notificationWithoutEngine {
                handlers.RegisterEngineHandled(methodScope, method)
            }
        }
    }
    let outboundCancel = Route("$/cancelRequest", "clientGlobal", "core", handling: "engine")
    rows.Add(outboundCancel)
    handlers.RegisterEngineHandled("clientGlobal", "$/cancelRequest")

    Check(!ProtocolEngine(rows, handlers).Features.Contains("core"), "registered authored rows omit session.send")
    rows.Add(Route("session.send", "session", "core"))
    handlers.DeclareLeafProvided("session", "session.send")
    Check(!ProtocolEngine(rows, handlers).Features.Contains("core"), "declared leaf has no implementation")
    handlers.RegisterSession("session.send", (_, value, _) -> Reply(value))
    if let method = notificationWithoutEngine {
        let registration = if registerAsOutbound { "ordinary outbound registration" } else { "engine declaration alone" }
        Check(!ProtocolEngine(rows, handlers).Features.Contains("core"), "$registration does not implement '$method' for core")
        return
    }
    Check(ProtocolEngine(rows, handlers).Features.SequenceEqual([]string{"core"}), "complete canonical core")
    let _ = rows.Remove(outboundCancel)
    rows.Add(Route("$/cancelRequest", "clientGlobal", "test.cancel", handling: "engine"))
    Check(ProtocolEngine(rows, handlers).Features.SequenceEqual([]string{"test.cancel"}),
        "incoming cancellation does not cover the outgoing core member")
}

func CheckProtocolRouter() {
    CheckCanonicalCoreFeature()
    for method in []string{"session.event", "session.lifecycle", "session.resyncRequired"} {
        CheckCanonicalCoreFeature(method, registerAsOutbound: true)
    }
    CheckCanonicalCoreFeature("session.event")
    Check(RuntimeHost.CreateProtocolEngine().Features.Count == 0, "empty production schema")
    let handlers = NativeHandlerRegistry()
    let publicRoute = Route("catalog", "server", "catalog", declaresParams: false)
    let token = CancellationToken.None
    let args = JsonElement.Parse("{\"sample\":true}")
    let noArgs = default(JsonElement)
    ExpectInvalid([]NativeContractRoute{publicRoute}, handlers, "Missing required method 'catalog'")
    handlers.RegisterSession("catalog", (_, value, _) -> Reply(value))
    ExpectInvalid([]NativeContractRoute{publicRoute}, handlers, "scope mismatch")
    ExpectInvalid(Array.Empty[NativeContractRoute](), handlers, "Unknown native handler 'catalog'")
    ExpectInvalid([]NativeContractRoute{Route("session.mcp.getAgentTools", "session", "session.mcp")},
        NativeHandlerRegistry(), "cannot appear in the wire contract")

    let registered = NativeHandlerRegistry()
    let probe = RouterProbeBody()
    registered.RegisterServer("catalog", probe.Read)
    registered.RegisterSession("session.internal.read", (session, _, _) -> Reply(session.MirroredState))
    registered.RegisterSession("session.ui.handleHumanAskUser", (_, value, _) -> Reply(value))
    registered.RegisterSessionWithContext("session.workspace.info", (_, local, _, _) ->
        Reply(JsonElement.Parse(if local.PathStyle == SessionPathStyle.Posix { "true" } else { "false" })))
    registered.RegisterInProcessSession("session.mcp.getAgentTools", (_, value, _) -> Reply(value))
    registered.RegisterOutbound("clientSession", "providerToken.acquire")
    registered.RegisterOutbound("clientGlobal", "host.event")
    registered.RegisterEngineHandled("server", "connect")
    registered.DeclareLeafProvided("server", "catalog.describe")
    let contract = []NativeContractRoute{
        publicRoute,
        Route("catalog.describe", "server", "catalog"),
        Route("connect", "server", "core", handling: "engine"),
        Route("status.get", "server", "core", handling: "engine"),
        Route("session.internal.read", "session", "session.internal", "internal"),
        Route("session.ui.handleHumanAskUser", "session", "session.ui", "internal", true),
        Route("session.workspace.info", "session", "session.workspace"),
        Route("providerToken.acquire", "clientSession", "session.internal"),
        Route("host.event", "clientGlobal", "session.internal")
    }
    let engine = ProtocolEngine(contract, registered)
    let owner = engine.OpenTransportConnection(true)
    let other = engine.OpenTransportConnection(true)
    let direct = engine.DirectConnection
    let unsigned = engine.OpenTransportConnection(false)
    let extension = engine.OpenTransportConnection(true, extension: true)
    let session = ProtocolSession(owner, args)
    let localSession = ProtocolSession(owner, args, LocalSessionContext("/state", SessionPathStyle.Posix))
    let empty = owner.Registry
    Check(empty.ExternalTools.Count == 0 && empty.Commands.Count == 0 && empty.Workflows.Count == 0 &&
        empty.Providers.Count == 0 && empty.CallbackFlags.Count == 0 && empty.PendingCallbackOwnership.Count == 0,
        "connection registry starts empty")
    Check(!object.ReferenceEquals(empty, other.Registry), "per-connection registry")
    Check(CallOverDuplex(owner) == 1 &&
        direct.Dispatch("catalog", args, nil, token).Response != nil && probe.Calls == 2, "same handler for both doors")
    Check(owner.Dispatch("session.internal.read", noArgs, session, token).Response!!.GetAwaiter().GetResult().GetRawText() ==
        args.GetRawText(), "internal route from standard connection")
    Check(owner.Dispatch("session.ui.handleHumanAskUser", args, session, token).Response != nil, "authenticated owner")
    Check(other.Dispatch("session.ui.handleHumanAskUser", args, session, token).ErrorCode == -32601, "different connection")
    Check(unsigned.Dispatch("session.ui.handleHumanAskUser", args, ProtocolSession(unsigned, args), token).ErrorCode == -32601,
        "authentication required for owner-only routing")
    Check(extension.Dispatch("session.ui.handleHumanAskUser", args, ProtocolSession(extension, args), token).ErrorCode == -32601,
        "extension never owns")
    Check(direct.Dispatch("session.mcp.getAgentTools", args, session, token).Response != nil, "in-process route")
    Check(owner.Dispatch("session.mcp.getAgentTools", args, session, token).ErrorCode == -32601, "non-wire route")
    Check(owner.Dispatch("session.workspace.info", args, session, token).ErrorCode == -32601, "no local context")
    Check(owner.Dispatch("session.workspace.info", args, localSession, token).Response!!.GetAwaiter().GetResult().GetBoolean(),
        "local session context")
    for callback in []string{"providerToken.acquire", "host.event"} {
        Check(owner.Dispatch(callback, args, session, token).ErrorCode == -32601, "inbound callback '$callback'")
        Check(direct.Dispatch(callback, args, session, token).ErrorCode == -32601, "direct inbound callback '$callback'")
    }
    Check(owner.Dispatch("connect", args, nil, token).EngineHandled, "registered engine route")
    Check(owner.Dispatch("status.get", args, nil, token).ErrorCode == -32601, "not yet implemented engine route")
    Check(engine.Features.SequenceEqual([]string{"session.internal", "session.ui", "session.workspace"}), "whole features only")
    registered.RegisterServer("catalog.describe", (value, _) -> Reply(value))
    Check(!engine.Features.Contains("catalog") &&
        owner.Dispatch("catalog.describe", args, nil, token).ErrorCode == -32601, "published registry is immutable")
    Check(ProtocolEngine(contract, registered).Features.Contains("catalog"), "complete feature")
    Console.WriteLine("protocol router passed: ${string.Join(", ", engine.Features)}")
}

class RouterProbeBody {
    public var Calls int32

    public func Read(args JsonElement, token CancellationToken) Task[JsonElement] {
        Check(args.ValueKind == JsonValueKind.Undefined && token == CancellationToken.None, "no params and request token")
        Calls += 1
        return Reply(args)
    }
}
