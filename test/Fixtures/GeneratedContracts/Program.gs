package GeneratedContracts

import Galaxy.Contracts
import System
import System.Diagnostics
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import System.Text.Json
import System.Threading
import System.Threading.Tasks

func Check(ok bool, what string) {
    if !ok {
        throw InvalidOperationException(what)
    }
}

func CheckInvoice() {
    let context = RpcJsonContext.Default
    Check(!JsonSerializer.IsReflectionEnabledByDefault && context.Options.AllowOutOfOrderMetadataProperties, "RPC options")
    let fields = "{\"signed\":9223372036854775807,\"costUsd\":0.1,\"unsigned\":18446744073709551615," +
        "\"currency\":\"future\",\"maxSessionCostUsd\":0.2,\"charge\":0.3,\"refund\":0.4,"
    let secret = "\"secret\":\"hidden-token\"}"
    for extra in []string{"", "\"limit\":null,", "\"limit\":0.5,\"note\":null,\"raw\":{\"\\ud800\":\"\\udfff\"},"} {
        let json = fields + extra + secret
        let invoice = JsonSerializer.Deserialize(json, context.Invoice)
        let cost decimal = invoice.CostUsd
        Check(cost == 0.1m && invoice.MaxSessionCostUsd == 0.2m && invoice.Charge == 0.3m && invoice.Refund == 0.4m, "money")
        Check(invoice.Signed == int64.MaxValue && invoice.Unsigned == uint64.MaxValue, "integer bounds")
        Check(invoice.Currency!!.Value == "future" && Currency.Usd == "usd", "extensible enum")
        Check(invoice.Note.ValueKind == (if extra.Contains("note") { JsonValueKind.Null } else { JsonValueKind.Undefined }), "missing vs null")
        Check(invoice.Limit.Present == (extra != ""), "optional amount presence")
        Check(if extra.Contains("0.5") { invoice.Limit.Value == 0.5m } else { invoice.Limit.Value == nil }, "nullable amount")
        Check(invoice.Secret == "hidden-token" && !invoice.ToString()!!.Contains("hidden-token"), "secret in ToString")
        Check(!typeof(Invoice).IsDefined(typeof(DebuggerDisplayAttribute), false), "unsafe DebuggerDisplay")
        Check(JsonSerializer.Serialize(invoice, context.Invoice) == json, "wire order or value changed")
    }
}

func CheckUnions() {
    let context = SessionEventsJsonContext.Default
    let prefix = "{\"id\":\"1\",\"timestamp\":\"now\",\"parentId\":null,"
    let raw = "{\"\\ud800\":[18446744073709551615, \"\\udc00\",null]}"
    let unknown = JsonSerializer.Deserialize(prefix + "\"ignored\":true,\"data\":$raw,\"type\":\"FuTure.V2\"}", context.SessionEvent)
    Check(unknown is UnknownSessionEvent && unknown.Type == "FuTure.V2", "unknown event discriminator")
    Check(cast[UnknownSessionEvent](unknown).RawData.GetRawText() == raw, "opaque event data")
    let roundTrip = JsonSerializer.Serialize(unknown, context.SessionEvent)
    Check(roundTrip == prefix + "\"type\":\"FuTure.V2\",\"data\":$raw}", "opaque event wire")
    Console.WriteLine(roundTrip)
    let known = JsonSerializer.Deserialize(prefix + "\"ignored\":1,\"data\":{\"ignored\":2,\"text\":\"ok\"," +
        "\"details\":{\"ignored\":3,\"n\":7},\"raw\":$raw},\"type\":\"user.message\",\"ephemeral\":false}", context.SessionEvent)
    Check(known is UserMessageEvent && cast[UserMessageEvent](known).Data.Text == "ok", "event payload")
    Check(JsonSerializer.Serialize(known, context.SessionEvent) == prefix + "\"type\":\"user.message\",\"data\":" +
          "{\"text\":\"ok\",\"details\":{\"n\":7},\"raw\":$raw},\"ephemeral\":false}", "known event unknown fields")

    let rpc = RpcJsonContext.Default
    let decision = "{\"payload\":$raw,\"kind\":\"vNext\"}"
    let other = JsonSerializer.Deserialize(decision, rpc.Decision)
    Check(other is UnknownDecision && other.Kind == "vNext", "unknown kind")
    Check(cast[UnknownDecision](other).RawData.GetRawText() == decision, "raw decision")
    Check(JsonSerializer.Serialize(other, rpc.Decision) == decision, "unknown kind wire")
    let knownDecision = JsonSerializer.Deserialize("{\"reason\":\"no\",\"ignored\":true,\"kind\":\"deny\"}", rpc.Decision)
    Check(knownDecision is DecisionDeny && cast[DecisionDeny](knownDecision).Data.Reason == "no", "kind payload")
    Check(JsonSerializer.Serialize(knownDecision, rpc.Decision) == "{\"kind\":\"deny\",\"reason\":\"no\"}", "known kind wire")
}

func CheckTables() {
    let route = ContractRouterTable.Lookup("session.send")!!
    Check(route.Scope == "session" && route.ImplementationPath == "send" && route.ParamsArity == 1, "session route")
    Check(route.Access.OwnerOnly && route.Access.NoExtension && route.Access.LocalAuthority, "admission flags")
    Check(ContractRouterTable.Lookup("providerToken.acquire")!!.Scope == "clientSession", "session callback route")
    Check(ContractRouterTable.Lookup("host.event")!!.Scope == "clientGlobal", "global callback route")
    Check(ContractRouterTable.Lookup("preview")!!.ParamsArity == 0, "no params")
    Check(ContractRouterTable.Lookup("status.get") == nil, "engine route leaked")
    Check(ContractMetadataTable.Lookup("status.get")!!.Handling == "engine", "engine metadata")
    let metadata = ContractMetadataTable.Lookup("hidden")!!
    Check(metadata.Stability == "experimental" && metadata.Feature == "server" && metadata.Visibility == "internal", "metadata")
    Check(ContractMetadataTable.Lookup("session.send")!!.Access.OwnerOnly, "metadata access")
    Check(ContractExperimentalFieldsTable.Lookup("session.create")!!.SequenceEqual([]string{"callbacks", "callbacks.onPlan", "preview"}), "create fields")
    Check(ContractExperimentalFieldsTable.Lookup("session.resume")!!.Single() == "onTask", "resume callback")
    Check(ContractExperimentalFieldsTable.Lookup("connect")!!.Single() == "purpose", "connect field")
    Check(ContractExperimentalFieldsTable.Lookup("session.send")!!.Single() == "extra", "send field")
    Check(typeof(ServerRpcProxy).GetMethod("HiddenAsync") == nil && typeof(SessionRpcProxy).GetMethod("HiddenAsync") == nil, "internal method leaked")
    Check(!typeof(InternalServerRpcProxy).IsPublic && !typeof(InternalSessionRpcProxy).IsPublic, "internal proxy leaked")
    for method in []MethodInfo{
        typeof(ServerRpcProxy).GetMethod("PreviewAsync")!!,
        typeof(SessionRpcProxy).GetMethod("HistoryReadAsync")!!,
        typeof(InternalServerRpcProxy).GetMethod("HiddenAsync", BindingFlags.NonPublic | BindingFlags.Instance)!!,
        typeof(InternalSessionRpcProxy).GetMethod("HiddenAsync", BindingFlags.NonPublic | BindingFlags.Instance)!!,
        typeof(IProviderTokenHandler).GetMethod("AcquireAsync")!!,
        typeof(ClientRpcHandlers).GetMethod("RegisterProviderToken")!!
    } {
        Check(method.GetCustomAttribute[ExperimentalAttribute]().DiagnosticId == "GALAXY0001", "experimental metadata")
    }
    Check(!typeof(SessionRpcProxy).GetMethod("SendAsync")!!.IsDefined(typeof(ExperimentalAttribute), false), "stable method")
}

class RecordingTransport : IContractRpcTransport {
    public var LastMethod string = ""
    public var Id string = ""
    public var Parameters JsonElement = default(JsonElement)
    public var Notification string = ""
    public var CancelId string? = nil
    public var Registered string = ""
    public var Session string? = nil
    public var Callback Func[JsonElement, CancellationToken, Task[JsonElement]]? = nil
    public let Response TaskCompletionSource[JsonElement] = TaskCompletionSource[JsonElement]()

    public func RequestAsync(id string, method string, parameters JsonElement) Task[JsonElement] {
        Id = id
        LastMethod = method
        Parameters = parameters
        if method == "session.send" {
            return Response.Task
        }
        return Task.FromResult(JsonElement.Parse("{}"))
    }

    public func Notify(method string, parameters JsonElement) {
        Notification = method
        CancelId = parameters.GetProperty("id").GetString()
    }

    public func Register(method string, sessionId string?, callback Func[JsonElement, CancellationToken, Task[JsonElement]]) {
        Registered = method
        Session = sessionId
        Callback = callback
    }
}

class Handlers : IProviderTokenHandler, IHostHandler {
    public var Message string? = nil

    public func AcquireAsync(parameters ProviderTokenAcquireParams, token CancellationToken) Task[ProviderTokenAcquireResult] {
        return Task.FromResult(ProviderTokenAcquireResult{Token: "for-" + parameters.SessionId})
    }

    public func EventAsync(parameters HostEventParams, token CancellationToken) Task {
        Message = parameters.Message
        return Task.CompletedTask
    }
}

func CheckTransport() {
    let transport = RecordingTransport()
    let none = CancellationToken.None
    // Deliberately unsuppressed. A compiler that starts enforcing the attribute
    // will fail this build and require a conscious update to the toolchain ADR.
    let _ = ServerRpcProxy(transport).PreviewAsync(none).GetAwaiter().GetResult()
    Check(transport.LastMethod == "preview" && transport.Parameters.ValueKind == JsonValueKind.Undefined, "unsuppressed call")
    let _ = InternalServerRpcProxy(transport).HiddenAsync(none).GetAwaiter().GetResult()
    Check(transport.LastMethod == "hidden", "internal server proxy")
    let _ = InternalSessionRpcProxy(transport, "bound").HiddenAsync(SessionHiddenParams(), none).GetAwaiter().GetResult()
    Check(transport.LastMethod == "session.hidden" && transport.Parameters.GetProperty("sessionId").GetString() == "bound", "internal session proxy")
    using let completed = CancellationTokenSource()
    let _ = SessionRpcProxy(transport, "bound").HistoryReadAsync(SessionHistoryReadParams(), completed.Token).GetAwaiter().GetResult()
    completed.Cancel()
    Check(transport.Notification == "", "completed request retained a cancellation hook")
    using let cancel = CancellationTokenSource()
    let parameters = SessionSendParams{SessionId: "wrong", Prompt: "hello"}
    let pending = SessionRpcProxy(transport, "bound").SendAsync(parameters, cancel.Token)
    Check(transport.LastMethod == "session.send" && transport.Parameters.GetRawText() == "{\"sessionId\":\"bound\",\"prompt\":\"hello\"}", "bound request")
    Check(parameters.SessionId == "wrong", "caller params mutated")
    cancel.Cancel()
    Check(transport.Notification == "$/cancelRequest" && transport.Id != "" && transport.CancelId == transport.Id, "request cancellation")
    try {
        let _ = pending.GetAwaiter().GetResult()
        throw InvalidOperationException("Expected cancellation")
    } catch (OperationCanceledException) { }
    let handlers = Handlers()
    ClientRpcHandlers.RegisterProviderToken(transport, "bound", handlers)
    Check(transport.Registered == "providerToken.acquire" && transport.Session == "bound", "session registration")
    let reply = transport.Callback!!.Invoke(JsonElement.Parse("{\"sessionId\":\"bound\"}"), none).GetAwaiter().GetResult()
    Check(reply.GetProperty("token").GetString() == "for-bound", "session dispatch")
    ClientRpcHandlers.RegisterHost(transport, handlers)
    Check(transport.Registered == "host.event" && transport.Session == nil, "global registration")
    let _ = transport.Callback!!.Invoke(JsonElement.Parse("{\"message\":\"ok\"}"), none).GetAwaiter().GetResult()
    Check(handlers.Message == "ok", "global dispatch")
}

func Main() {
    CheckInvoice()
    CheckUnions()
    CheckTables()
    CheckTransport()
    Console.WriteLine("contract fixture passed")
}
