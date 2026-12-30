package GeneratedContracts

import Galaxy.Contracts
import System
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import System.Runtime.CompilerServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks

func Check(ok bool, what string) {
    if !ok {
        throw InvalidOperationException(what)
    }
}

class RecordingTransport : IContractRpcTransport {
    public var Parameters JsonElement = default(JsonElement)
    public var Method string = ""
    public var Id string = ""
    public var Notification string = ""
    public var CancelId string? = nil
    public let Response TaskCompletionSource[JsonElement] = TaskCompletionSource[JsonElement]()

    public func RequestAsync(id string, method string, parameters JsonElement) Task[JsonElement] {
        Id = id
        Method = method
        Parameters = parameters
        return if method == "session.send" { Response.Task } else { Task.FromResult(JsonElement.Parse("null")) }
    }

    public func Notify(method string, parameters JsonElement) {
        Notification = method
        CancelId = parameters.GetProperty("id").GetString()
    }

    public func Register(method string, sessionId string?, callback Func[JsonElement, CancellationToken, Task[JsonElement]]) {}
}

func CheckSerialization() {
    let rpc = RpcJsonContext.Default
    let wire = "{\"sequence\":9007199254740993,\"status\":null,\"data\":{\"count\":18446744073709551615},\"optionalCount\":9007199254740993}"
    let record = JsonSerializer.Deserialize(wire, rpc.FixtureRecord)
    Check(record.Sequence == 9007199254740993 && record.OptionalCount.Present &&
          record.OptionalCount.Value == 9007199254740993 && JsonSerializer.Serialize(record, rpc.FixtureRecord) == wire,
          "typed and raw integers remain exact")
    let withoutStatus = "{\"sequence\":9223372036854775807,\"data\":{\"count\":18446744073709551615}}"
    let omitted = JsonSerializer.Deserialize(withoutStatus, rpc.FixtureRecord)
    Check(omitted.Sequence == int64.MaxValue && JsonSerializer.Serialize(omitted, rpc.FixtureRecord) == withoutStatus,
          "the maximum signed integer stays exact and an absent status stays absent")
    let diagnosticWire = "{\"sequence\":1,\"data\":{},\"diagnosticSignedCount\":-1e0,\"diagnosticUnsignedCount\":1e0}"
    let diagnosticCounts = JsonSerializer.Deserialize(diagnosticWire, rpc.FixtureRecord)
    Check(diagnosticCounts.DiagnosticSignedCount?.Value == -1 && diagnosticCounts.DiagnosticUnsignedCount?.Value == 1 &&
          JsonSerializer.Serialize(diagnosticCounts, rpc.FixtureRecord) == diagnosticWire.Replace("1e0", "1"),
          "RPC-only diagnostics scalar wrappers round-trip integral exponents")

    let costs = "{\"costUsd\":\"pending\",\"maxSessionCostUsd\":9007199254740993.25}"
    let decodedCosts = JsonSerializer.Deserialize(costs, rpc.FixtureCosts)
    Check(decodedCosts.CostUsd == "pending" && decodedCosts.MaxSessionCostUsd == 9007199254740993.25m &&
          JsonSerializer.Serialize(decodedCosts, rpc.FixtureCosts) == costs, "numeric money keeps precision without coercing text")

    let fractionalCosts = "{\"costUsd\":\"pending\",\"maxSessionCostUsd\":0.1}"
    let fractional = JsonSerializer.Deserialize(fractionalCosts, rpc.FixtureCosts)
    Check(fractional.MaxSessionCostUsd == 0.1m && JsonSerializer.Serialize(fractional, rpc.FixtureCosts) == fractionalCosts,
          "decimal 0.1 round-trips exactly")

    let events = SessionEventsJsonContext.Default
    let envelope = "{\"type\":\"FuTure.V2\",\"data\":{\"\\ud800\":[18446744073709551615,\"\\udc00\",null]}," +
                   "\"id\":\"1\",\"timestamp\":\"now\",\"parentId\":null}"
    let decoded = JsonSerializer.Deserialize(envelope, events.SessionEvent)
    Check(decoded is UnknownSessionEvent && JsonSerializer.Serialize(decoded, events.SessionEvent) == envelope,
          "unknown event preserves opaque data")
    let crossDocument = "{\"sequence\":1,\"data\":{},\"event\":$envelope}"
    let withEvent = JsonSerializer.Deserialize(crossDocument, rpc.FixtureRecord)
    Check(withEvent.Event is UnknownSessionEvent && JsonSerializer.Serialize(withEvent, rpc.FixtureRecord) == crossDocument,
          "the RPC context round-trips the shared event type without a second declaration")
    let crossDocumentLists = "{\"sequence\":1,\"data\":{},\"sharedLists\":[[{\"diagnostic\":{\"message\":\"test\"},\"count\":1}]]}"
    for number in []string{"1.0", "1e0"} {
        let withLists = JsonSerializer.Deserialize(crossDocumentLists.Replace("\"count\":1", "\"count\":$number"), rpc.FixtureRecord)
        Check(JsonSerializer.Serialize(withLists, rpc.FixtureRecord) == crossDocumentLists,
              "the RPC context round-trips shared collections and their unsigned integer converter dependencies")
    }
    let sharedModel = FixtureSharedModelBuilder(LifecycleDiagnostic{Message: "test"}).Build()
    Check(sharedModel.Diagnostic?.Message == "test", "event builders use the shared diagnostics DTO")
    let annotated = envelope.Replace("\"id\":", "\"__galaxyOriginatingMessageId\":\"private\",\"id\":")
    Check(JsonSerializer.Serialize(JsonSerializer.Deserialize(annotated, events.SessionEvent), events.SessionEvent) == envelope,
          "external event serialization removes private envelope state")
    let noticeWire = "{\"type\":\"fixture.notice\",\"data\":{},\"id\":\"a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11\"," +
                     "\"timestamp\":\"2026-12-18T18:00:00.000Z\",\"parentId\":null,\"origin\":\"terminal\",\"trace\":{\"id\":9007199254740993}}"
    let notice = cast[FixtureNoticeEvent](JsonSerializer.Deserialize(noticeWire, events.SessionEvent))
    Check(notice.Fields.Origin == "terminal" && notice.AdditionalProperties.Count == 1 &&
          notice.AdditionalProperties["trace"].GetProperty("id").GetInt64() == 9007199254740993 &&
          JsonSerializer.Serialize[SessionEvent](notice, events.SessionEvent) == noticeWire,
          "known events round-trip required fields and extras from the variant envelope")
    notice.Fields.Origin = "api"
    notice.AdditionalProperties["origin"] = JsonElement.Parse("\"duplicate\"")
    notice.AdditionalProperties["id"] = JsonElement.Parse("\"duplicate\"")
    notice.AdditionalProperties["__galaxyOriginatingMessageId"] = JsonElement.Parse("\"private\"")
    notice.AdditionalProperties["galaxyArchive"] = JsonElement.Parse("\"private\"")
    Check(JsonSerializer.Serialize[SessionEvent](notice, events.SessionEvent) == noticeWire.Replace("\"terminal\"", "\"api\""),
          "variant extras cannot shadow named fields or leak private envelope state")
    Check(notice.Envelope.AdditionalProperties.Count == 0, "dispatch puts open-variant extras only in the variant")
    notice.Envelope.AdditionalProperties["trace"] = JsonElement.Parse("\"stale shared copy\"")
    Check(notice.AdditionalProperties.Remove("trace") &&
          JsonSerializer.Serialize[SessionEvent](notice, events.SessionEvent) ==
              noticeWire.Replace("\"terminal\",\"trace\":{\"id\":9007199254740993}", "\"api\""),
          "open variants own their extras; deleting an extra leaves no stale copy in the shared envelope")
    Check(SessionEventPersistence.IsAlwaysEphemeral("session.idle") && SessionEventPersistence.IsInternal("session.usage_record") &&
          !SessionEventPersistence.IsInternal("user.message"), "event policy remains available with full trimming")
    Console.WriteLine(envelope)
}

func CheckForeignIntegerPayloads() {
    let signed = "fixture.signed_counter"
    let unsigned = "fixture.unsigned_counter"
    for number in []string{"1.0", "1e0"} {
        let signedData = JsonElement.Parse("-$number")
        let unsignedData = JsonElement.Parse(number)
        Check(SessionEventRecordValidator.ValidatePayload(signed, signedData).IsValid &&
              SessionEventRecordValidator.ValidatePayload(unsigned, unsignedData).IsValid,
              "event validation accepts integral JSON numbers")
        let signedEvent = cast[FixtureSignedCounterEvent](SessionEvent.FromEnvelope(SessionEventEnvelope{Type: signed, Data: signedData}))
        let unsignedEvent = cast[FixtureUnsignedCounterEvent](SessionEvent.FromEnvelope(SessionEventEnvelope{Type: unsigned, Data: unsignedData}))
        Check(signedEvent.Data.Value == -1 && unsignedEvent.Data.Value == 1,
              "foreign signed and unsigned scalar payloads bind exactly the numbers that event validation accepts")
    }
}

func CheckCancellationIds() {
    let rpc = RpcJsonContext.Default
    for (id, kind) in [](string, JsonValueKind){
        ("null", JsonValueKind.Null), ("9007199254740993.25", JsonValueKind.Number), ("\"request-7\"", JsonValueKind.String)
    } {
        let wire = "{\"id\":$id}"
        let incoming = JsonSerializer.Deserialize(wire, rpc.CancelRequestParams)
        let outgoing = JsonSerializer.Deserialize(wire, rpc.Outgoing_CancelRequest_Params)
        let scalar = JsonSerializer.Deserialize(id, rpc.RequestId)
        Check(incoming.Id.ValueKind == kind && JsonSerializer.Serialize(incoming, rpc.CancelRequestParams) == wire,
              "incoming cancellation ID round-trip: $id")
        Check(outgoing.Id.ValueKind == kind && JsonSerializer.Serialize(outgoing, rpc.Outgoing_CancelRequest_Params) == wire,
              "outgoing cancellation ID round-trip: $id")
        Check(scalar.Value.ValueKind == kind && JsonSerializer.Serialize(scalar, rpc.RequestId) == id,
              "RequestId scalar round-trip: $id")
    }
}

func CheckNativeRouterTable() {
    let rows = NativeRouterTable.All
    let send = rows.Single(route -> route.WireName == "session.send")
    Check(send.Scope == "session" && send.ImplementationPath.SequenceEqual([]string{"send"}) &&
        send.DeclaresParams && send.ImplementationNameOverride == "sendNative" && send.Access.OwnerOnly &&
        send.Access.LocalAuthority && send.Access.NoExtension && send.Visibility == "public" &&
        send.Feature == "core" && send.Stability == "stable", "native route lost declaration metadata")
    let reload = rows.Single(route -> route.WireName == "session.mcp.reloadWithConfig")
    Check(reload.Scope == "session" && reload.ImplementationPath.SequenceEqual([]string{"mcp", "reloadWithConfig"}) &&
        reload.DeclaresParams && reload.ImplementationNameOverride == nil && !reload.Access.OwnerOnly &&
        !reload.Access.LocalAuthority && !reload.Access.NoExtension && reload.Visibility == "internal" &&
        reload.Feature == "session.mcp" && reload.Stability == "experimental", "internal reload metadata changed")
    Check(!rows.Single(route -> route.WireName == "preview").DeclaresParams, "parameterless route has no declared params")
    let cancel = rows.Where(route -> route.WireName == "$/cancelRequest").ToArray()
    Check(cancel.Length == 2 && cancel[0].Scope == "server" && cancel[1].Scope == "clientGlobal" &&
        cancel.All(route -> route.EngineHandled), "native route table lost direction-specific cancellation metadata")
    for route in rows {
        Console.WriteLine("native route ${route.Scope} ${route.WireName} ${string.Join("|", route.ImplementationPath)}")
    }
}

func CheckExperimentalMethod(method MethodInfo) {
    let attribute = method.GetCustomAttribute[ExperimentalAttribute]()
    Check(attribute?.DiagnosticId == "GALAXY0001", "${method.Name} has no GALAXY0001 experimental metadata")
}

func CheckExperimentalMetadata() {
    CheckExperimentalMethod(typeof(ServerRpcProxy).GetMethod("PreviewAsync")!!)
    CheckExperimentalMethod(typeof(ServerRpcProxy).GetMethod("SettingsReadAsync")!!)
    CheckExperimentalMethod(typeof(ClientRpcHandlers).GetMethod("RegisterSettings")!!)
    CheckExperimentalMethod(typeof(ClientRpcHandlers).GetMethod("RegisterHost")!!)
    Check(!typeof(SessionRpcProxy).GetMethod("SendAsync")!!.IsDefined(typeof(ExperimentalAttribute), false),
          "stable session method must not be marked experimental")
}

func CheckTransport() {
    let transport = RecordingTransport()
    // This call is intentionally unsuppressed to probe experimental diagnostics.
    let result = ServerRpcProxy(transport).PreviewAsync(CancellationToken.None).GetAwaiter().GetResult()
    Check(result == nil && transport.Method == "preview" && transport.Parameters.ValueKind == JsonValueKind.Undefined,
          "nullable result and parameterless experimental method")

    using let cancel = CancellationTokenSource()
    let parameters = SessionSendParams{SessionId: "caller", Prompt: "hello"}
    let pending = SessionRpcProxy(transport, "bound").SendAsync(parameters, cancel.Token)
    Check(transport.Method == "session.send" &&
          transport.Parameters.GetRawText() == "{\"sessionId\":\"bound\",\"prompt\":\"hello\"}" &&
          parameters.SessionId == "caller", "session binding does not mutate caller parameters")
    cancel.Cancel()
    Check(transport.Notification == "$/cancelRequest" && transport.CancelId == transport.Id, "bound request cancellation")
    try {
        let _ = pending.GetAwaiter().GetResult()
        throw InvalidOperationException("Expected cancellation")
    } catch (OperationCanceledException) { }
}

@MethodImpl(MethodImplOptions.NoInlining)
func FaultTransportAfterCallerCancels(fault Exception) WeakReference {
    let transport = RecordingTransport()
    using let cancel = CancellationTokenSource()
    let request = SessionRpcProxy(transport, "bound").SendAsync(
        SessionSendParams{SessionId: "caller", Prompt: "hello"}, cancel.Token)
    cancel.Cancel()
    try {
        let _ = request.GetAwaiter().GetResult()
        throw InvalidOperationException("Expected cancellation")
    } catch (OperationCanceledException) { }
    Check(!transport.Response.Task.IsCompleted, "cancelling the caller does not complete the transport task")
    transport.Response.SetException(fault)
    return WeakReference(transport.Response.Task)
}

func CheckLateTransportFaultIsObserved() {
    let fault = InvalidOperationException("late transport fault")
    var unobserved = false
    let handler = EventHandler[UnobservedTaskExceptionEventArgs]((_, args) -> {
        for error in args.Exception.Flatten().InnerExceptions {
            if Object.ReferenceEquals(error, fault) {
                unobserved = true
                args.SetObserved()
            }
        }
    })
    TaskScheduler.UnobservedTaskException += handler
    try {
        let taskReference = FaultTransportAfterCallerCancels(fault)
        // Bound collection by the 30 s TestWatchdog.Timeout, which this fixture cannot reference.
        let collected = SpinWait.SpinUntil(() -> {
            GC.Collect()
            GC.WaitForPendingFinalizers()
            return !taskReference.IsAlive
        }, TimeSpan.FromSeconds(30))
        GC.Collect()
        GC.WaitForPendingFinalizers()
        Check(collected && !unobserved, "a late transport fault must be observed after caller cancellation")
    } finally {
        TaskScheduler.UnobservedTaskException -= handler
    }
}

func Main() {
    CheckSerialization()
    CheckForeignIntegerPayloads()
    CheckCancellationIds()
    CheckNativeRouterTable()
    CheckExperimentalMetadata()
    CheckTransport()
    CheckLateTransportFaultIsObserved()
    Console.WriteLine("contract fixture passed")
}
