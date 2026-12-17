package GeneratedContracts

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Diagnostics
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import System.Text.Json
import System.Text.Json.Serialization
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

func CheckMaps() {
    let rpc = RpcJsonContext.Default
    let headers = "{\"z\":\"last\",\"a\":\"first\"}"
    let parameters = "{\"deep\":[null,9223372036854775807,{\"flag\":true}]}"
    let wire = "{\"headers\":$headers,\"parameters\":$parameters,\"extensions\":{\"x\":42},\"custom\":1,\"extra\":null}"
    let provider = JsonSerializer.Deserialize(wire, rpc.Provider)
    let typed Dictionary[string, string] = provider.Headers!!
    Check(typed["a"] == "first" && provider.Parameters.GetRawText() == parameters, "map and free-form object")
    Check(provider.AdditionalProperties["custom"].GetInt32() == 1, "extension data")
    Check(JsonSerializer.Serialize(provider, rpc.Provider) == wire, "map, extension or free-form wire order")
    let standalone = JsonSerializer.Deserialize(headers, rpc.Headers)
    Check(standalone.Value["z"] == "last" && JsonSerializer.Serialize(standalone, rpc.Headers) == headers, "named dictionary")
    let result = JsonSerializer.Deserialize(parameters, rpc.StatusGetResult)
    Check(JsonSerializer.Serialize(result, rpc.StatusGetResult) == parameters, "free-form method result")
}

func CheckNullableShapes() {
    let info = RpcJsonContext.Default.NullableOptions
    let empty = JsonSerializer.Deserialize("{}", info)
    Check(!empty.Currency.Present && !empty.Decision.Present && !empty.Numbers.Present, "absent nullable properties")
    Check(JsonSerializer.Serialize(empty, info) == "{}", "absent optional const")
    let nulls = "{\"currency\":null,\"decision\":null,\"filter\":\"*\",\"numbers\":null,\"marker\":\"included\"}"
    let explicitNull = JsonSerializer.Deserialize(nulls, info)
    Check(explicitNull.Currency.Present && explicitNull.Currency.Value == nil, "anyOf null")
    Check(explicitNull.Decision.Present && explicitNull.Decision.Value == nil, "oneOf null")
    Check(explicitNull.Numbers.Present && explicitNull.Numbers.Value == nil, "nullable array")
    Check(JsonSerializer.Serialize(explicitNull, info) == nulls, "nulls, heterogeneous string and optional const")
    let wire = "{\"currency\":\"future\",\"decision\":{\"flag\":true,\"kind\":\"next\"},\"filter\":[\"a\",\"b\"],\"numbers\":[1,null,3],\"tag\":\"abc\"}"
    let options = JsonSerializer.Deserialize(wire, info)
    Check(options.Currency.Value!!.Value == "future", "nullable enum reference")
    Check(options.Decision.Value is UnknownDecision && options.Decision.Value!!.Kind == "next", "nullable kind fallback")
    let numbers List[int64?] = options.Numbers.Value!!
    Check(numbers.Count == 3 && numbers[1] == nil && numbers[2] == 3, "nullable array item")
    Check(JsonSerializer.Serialize(options, info) == wire, "heterogeneous array and nullable references")
    let decision = JsonSerializer.Deserialize("{\"decision\":{\"kind\":\"allow\"}}", info)
    Check(decision.Decision.Value is DecisionAllow, "nullable known kind")
}

func CheckNullRequestId() {
    let info = RpcJsonContext.Default.RequestId
    let missing RequestId? = nil
    Check(JsonSerializer.Serialize(missing, typeof(RequestId), RpcJsonContext.Default) == "null", "null request ID")
    Check(JsonSerializer.Serialize(RequestId(default(JsonElement)), info) == "null", "undefined request ID")
    let parsed = JsonSerializer.Deserialize("null", info)
    Check(JsonSerializer.Serialize(parsed, info) == "null", "parse-error ID round-trip")
}

func CheckUnions() {
    let context = SessionEventsJsonContext.Default
    let prefix = "{\"id\":\"1\",\"timestamp\":\"now\",\"parentId\":null,"
    let raw = "{\"\\ud800\":[18446744073709551615, \"\\udc00\",null]}"
    let unknownWire = prefix + "\"ignored\":true,\"data\":$raw,\"type\":\"FuTure.V2\"}"
    let unknown = JsonSerializer.Deserialize(unknownWire, context.SessionEvent)
    Check(unknown is UnknownSessionEvent && unknown.Type == "FuTure.V2", "unknown event discriminator")
    Check(cast[UnknownSessionEvent](unknown).RawData.GetRawText() == raw, "opaque event data")
    let roundTrip = JsonSerializer.Serialize(unknown, context.SessionEvent)
    Check(roundTrip == unknownWire, "opaque unknown event raw element wire")
    Console.WriteLine(roundTrip)
    for tag in []string{"session.start", "new.event"} {
        let eventJson = prefix + "\"type\":\"$tag\",\"data\":{},\"checkpoint\":true}"
        let checkpoint = JsonSerializer.Deserialize(eventJson, context.SessionEvent)
        Check(checkpoint.Envelope.Checkpoint == true && JsonSerializer.Serialize(checkpoint, context.SessionEvent) == eventJson, "additive envelope field")
    }
    for property in context.SessionEventEnvelope.Properties.Concat(context.MessageData.Properties) {
        Check(!property.Name.StartsWith("__galaxy", StringComparison.Ordinal), "private user.message member")
    }
    let knownData = "{\"ignored\":2,\"text\":\"ok\",\"agentMode\":\"shell\",\"details\":{\"ignored\":3,\"n\":7},\"raw\":$raw}"
    let known = JsonSerializer.Deserialize(prefix + "\"ignored\":1,\"__galaxyOriginatingMessageId\":\"private\"," +
        "\"__galaxyNonObjectiveContinuationCount\":2,\"data\":$knownData,\"type\":\"user.message\",\"ephemeral\":false}", context.SessionEvent)
    Check(known is UserMessageEvent && cast[UserMessageEvent](known).Data.Text == "ok", "event payload")
    Check(known.RawData.GetProperty("ignored").GetInt32() == 2, "raw data kept beside typed view")
    Check(JsonSerializer.Serialize(known, context.SessionEvent) == prefix + "\"type\":\"user.message\",\"data\":$knownData,\"ephemeral\":false}", "known event preserves raw payload and strips private envelope fields")
    Check(JsonSerializer.Serialize(cast[UserMessageEvent](known).Data, context.MessageData) ==
          "{\"text\":\"ok\",\"agentMode\":\"shell\",\"details\":{\"n\":7},\"raw\":$raw}", "typed payload view omits unknown fields")

    // JsonNode transforms on both known and UnknownSessionEvent events (NativeAOT-safe).
    let transformedUnknown = unknown.TransformDataObject(obj -> {
        obj["added"] = "v2"
    })
    Check(transformedUnknown is UnknownSessionEvent && transformedUnknown.RawData.GetProperty("added").GetString() == "v2", "unknown JsonNode transform")
    let transformedUnknownWire = JsonSerializer.Serialize(transformedUnknown, context.SessionEvent)
    Check(transformedUnknownWire.Contains("\"ignored\":true,\"data\":", StringComparison.Ordinal) &&
          transformedUnknownWire.EndsWith(",\"type\":\"FuTure.V2\"}", StringComparison.Ordinal), "unknown transform preserves top-level fields and key order")
    let transformedKnown = known.TransformDataObject(obj -> {
        obj["text"] = "rewritten"
    })
    Check(transformedKnown is UserMessageEvent && cast[UserMessageEvent](transformedKnown).Data.Text == "rewritten", "known JsonNode transform")
    Check(JsonSerializer.Serialize(transformedKnown, context.SessionEvent).Contains("\"ignored\":2", StringComparison.Ordinal), "known transform preserves unmodeled payload fields")

    // NativeAOT-safe generated record checks and required-field writer builders.
    Check(SessionEventRecordValidator.IsKnownType("user.message") && !SessionEventRecordValidator.IsKnownType("FuTure.V2"), "known type table")
    Check(SessionEventRecordValidator.ValidatePayload("user.message", JsonElement.Parse("{\"text\":\"ok\",\"extra\":1}")).Status == SessionEventPayloadStatus.Valid, "valid payload with unknown field")
    Check(SessionEventRecordValidator.ValidatePayload("user.message", JsonElement.Parse("{}")).Status == SessionEventPayloadStatus.Invalid, "missing required field")
    Check(SessionEventRecordValidator.ValidatePayload("user.message", JsonElement.Parse("{\"text\":42}")).Status == SessionEventPayloadStatus.Invalid, "wrong field type")
    var builderThrew = false
    try {
        let _ = UserMessageEventBuilder().BuildData()
    } catch (InvalidOperationException) {
        builderThrew = true
    }
    Check(builderThrew, "builder without required field must fail")
    let builtMsg = UserMessageEventBuilder().WithText("hi").WithAgentMode("plan").BuildData()
    Check(builtMsg.Text == "hi" && builtMsg.AgentMode == "plan", "builder with required field")

    let rpc = RpcJsonContext.Default
    let decision = "{\"payload\":$raw,\"kind\":\"vNext\"}"
    let other = JsonSerializer.Deserialize(decision, rpc.Decision)
    Check(other is UnknownDecision && other.Kind == "vNext", "unknown kind")
    Check(cast[UnknownDecision](other).RawData.GetRawText() == decision, "raw decision")
    Check(JsonSerializer.Serialize(other, rpc.Decision) == decision, "unknown kind wire")
    let knownDecision = JsonSerializer.Deserialize("{\"reason\":\"no\",\"ignored\":true,\"kind\":\"deny\"}", rpc.Decision)
    Check(knownDecision is DecisionDeny && cast[DecisionDeny](knownDecision).Data.Reason == "no", "kind payload")
    Check(JsonSerializer.Serialize(knownDecision, rpc.Decision) == "{\"kind\":\"deny\",\"reason\":\"no\"}", "known kind wire")
    let constructed Decision = DecisionDeny(DecisionDenyPayload{Reason: "no"})
    Check(JsonSerializer.Serialize(constructed, rpc.Decision) == "{\"kind\":\"deny\",\"reason\":\"no\"}", "enum discriminator default")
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
    Check(!typeof(IInternalProviderTokenHandler).IsPublic && typeof(IProviderTokenHandler).GetMethod("InspectAsync") == nil, "internal callback leaked")
    Check(typeof(ClientRpcHandlers).GetMethod("RegisterInternalProviderToken") == nil, "internal registration leaked")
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
    public var CancelOnReturn CancellationTokenSource? = nil
    public let Response TaskCompletionSource[JsonElement] = TaskCompletionSource[JsonElement]()

    public func RequestAsync(id string, method string, parameters JsonElement) Task[JsonElement] {
        Id = id
        LastMethod = method
        Parameters = parameters
        if method == "session.send" {
            return Response.Task
        }
        let done = Task.FromResult(JsonElement.Parse("{}"))
        if let cancel = CancelOnReturn {
            cancel.Cancel()
        }
        return done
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

class Handlers : IProviderTokenHandler, IHostHandler, ISessionHandler, IGlobalSessionHandler, IInternalProviderTokenHandler {
    public var Message string? = nil

    public func AcquireAsync(parameters ProviderTokenAcquireParams, token CancellationToken) Task[ProviderTokenAcquireResult] {
        return Task.FromResult(ProviderTokenAcquireResult{Token: "for-" + parameters.SessionId})
    }

    public func EventAsync(parameters HostEventParams, token CancellationToken) Task {
        Message = parameters.Message
        return Task.CompletedTask
    }

    public func EventAsync(parameters SessionEventParams, token CancellationToken) Task {
        Message = "session-" + parameters.SessionId
        return Task.CompletedTask
    }

    public func LifecycleAsync(parameters SessionLifecycleParams, token CancellationToken) Task {
        Message = parameters.State
        return Task.CompletedTask
    }

    public func InspectAsync(parameters ProviderTokenInspectParams, token CancellationToken) Task {
        Message = "internal-" + parameters.SessionId
        return Task.CompletedTask
    }
}

class CancelDuringRead : JsonConverter[SessionSendResult] {
    private let cancel CancellationTokenSource

    public init(cancel CancellationTokenSource) {
        this.cancel = cancel
    }

    public override func Read(ref reader Utf8JsonReader, typeToConvert Type, options JsonSerializerOptions) SessionSendResult {
        cancel.Cancel()
        reader.Skip()
        return SessionSendResult{MessageId: "settled"}
    }

    public override func Write(writer Utf8JsonWriter, value SessionSendResult, options JsonSerializerOptions) {
        throw NotSupportedException()
    }
}

func CheckSettledCancellation() {
    using let immediate = CancellationTokenSource()
    let transport = RecordingTransport{CancelOnReturn: immediate}
    let _ = ServerRpcProxy(transport).PreviewAsync(immediate.Token).GetAwaiter().GetResult()
    Check(immediate.IsCancellationRequested && transport.Notification == "", "synchronously completed request was cancelled")

    using let decoding = CancellationTokenSource()
    let options = JsonSerializerOptions()
    options.Converters.Add(CancelDuringRead(decoding))
    let context = RpcJsonContext(options)
    let pending = ContractWire.RequestAsync(transport, "session.send", default(JsonElement), context.SessionSendResult, decoding.Token)
    transport.Response.SetResult(JsonElement.Parse("{}"))
    let result = pending.GetAwaiter().GetResult()
    Check(result.MessageId == "settled" && decoding.IsCancellationRequested && transport.Notification == "", "cancellation during decode")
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
    parameters.AdditionalProperties.Add("custom", JsonElement.Parse("42"))
    parameters.AdditionalProperties.Add("sessionId", JsonElement.Parse("\"wrong\""))
    let pending = SessionRpcProxy(transport, "bound").SendAsync(parameters, cancel.Token)
    Check(transport.LastMethod == "session.send" && transport.Parameters.GetRawText() == "{\"sessionId\":\"bound\",\"prompt\":\"hello\",\"custom\":42}", "bound request")
    Check(parameters.SessionId == "wrong" && parameters.AdditionalProperties.Count == 2, "caller params mutated")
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
    let callback = JsonElement.Parse("{\"sessionId\":\"bound\"}")
    ClientRpcHandlers.RegisterSession(transport, "bound", handlers)
    let _ = transport.Callback!!.Invoke(callback, none).GetAwaiter().GetResult()
    Check(transport.Registered == "session.event" && transport.Session == "bound" && handlers.Message == "session-bound", "scoped session callback")
    ClientRpcHandlers.RegisterGlobalSession(transport, handlers)
    let _ = transport.Callback!!.Invoke(JsonElement.Parse("{\"state\":\"ready\"}"), none).GetAwaiter().GetResult()
    Check(transport.Registered == "session.lifecycle" && transport.Session == nil && handlers.Message == "ready", "global session callback")
    ClientRpcHandlers.RegisterInternalProviderToken(transport, "bound", handlers)
    let _ = transport.Callback!!.Invoke(callback, none).GetAwaiter().GetResult()
    Check(transport.Registered == "providerToken.inspect" && handlers.Message == "internal-bound", "internal callback")
}

func Main() {
    CheckInvoice()
    CheckMaps()
    CheckNullableShapes()
    CheckNullRequestId()
    CheckUnions()
    CheckTables()
    CheckSettledCancellation()
    CheckTransport()
    Console.WriteLine("contract fixture passed")
}
