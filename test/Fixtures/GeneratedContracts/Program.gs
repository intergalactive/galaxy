package GeneratedContracts

import Galaxy.Contracts
import System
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
    let wire = "{\"sequence\":9007199254740993,\"status\":null,\"data\":{\"count\":18446744073709551615}}"
    let record = JsonSerializer.Deserialize(wire, rpc.FixtureRecord)
    Check(record.Sequence == 9007199254740993 && JsonSerializer.Serialize(record, rpc.FixtureRecord) == wire,
          "typed and raw integers remain exact")

    let events = SessionEventsJsonContext.Default
    let envelope = "{\"id\":\"1\",\"timestamp\":\"now\",\"parentId\":null,\"type\":\"FuTure.V2\"," +
                   "\"data\":{\"\\ud800\":[18446744073709551615,\"\\udc00\",null]}}"
    let decoded = JsonSerializer.Deserialize(envelope, events.SessionEvent)
    Check(decoded is UnknownSessionEvent && JsonSerializer.Serialize(decoded, events.SessionEvent) == envelope,
          "unknown event preserves opaque data")
    Console.WriteLine(envelope)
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

func Main() {
    CheckSerialization()
    CheckTransport()
    Console.WriteLine("contract fixture passed")
}
