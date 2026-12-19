package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import Galaxy.Contracts
import System
import System.Buffers
import System.Collections.Generic
import System.Text.Json

internal class HostEvent {
    internal let Kind string
    internal let Payload JsonElement
    internal let Session SessionScope?
    internal let Connection ConnectionScope?

    internal init(kind string, payload JsonElement, session SessionScope? = nil, connection ConnectionScope? = nil) {
        if !HostEventWire.IsKind(kind) || payload.ValueKind == JsonValueKind.Undefined ||
           (session != nil && connection != nil) {
            throw ArgumentException("Invalid host event.")
        }
        if kind == "remote_pairing_request" || kind == "ahp_pairing_request" || kind == "pairing_offer_closed" {
            if connection == nil || !IsPairingPayload(kind, payload) {
                throw ArgumentException("A pairing event requires its owning connection and a valid pairing payload.")
            }
        }
        Kind = kind
        Payload = payload.Clone()
        Session = session
        Connection = connection
    }

    internal prop Engine EngineScope? -> Session?.Engine ?? Connection?.Engine

    private func IsPairingPayload(kind string, value JsonElement) bool {
        if value.ValueKind != JsonValueKind.Object || !HasString(value, "pairingId") { return false }
        if kind == "pairing_offer_closed" {
            return HasString(value, "state") && value.GetProperty("state").GetString() == "cancelled"
        }
        if !HasString(value, "requestId") || !HasString(value, "clientName") || !HasString(value, "remoteAddress") {
            return false
        }
        if value.TryGetProperty("clientInfo", out let info) { return info.ValueKind == JsonValueKind.Object }
        return kind == "ahp_pairing_request"
    }

    private func HasString(value JsonElement, name string) bool ->
        value.TryGetProperty(name, out let field) && field.ValueKind == JsonValueKind.String
}

internal data class HostLogRecord(Kind string, Payload JsonElement, Scope HostEventScope)

internal shared class HostEventWire {
    internal const Method string = "host.event"
    private let kinds HashSet[string] = ReadKinds()

    internal func IsKind(kind string) bool -> kinds.Contains(kind)

    private func ReadKinds() HashSet[string] {
        using let api = JsonDocument.Parse(ContractSchemaBundle.GetDocumentBytes("api"))
        let values = api.RootElement.GetProperty("clientGlobal").GetProperty(Method)
            .GetProperty("params").GetProperty("properties").GetProperty("kind").GetProperty("enum")
        let result = HashSet[string](StringComparer.Ordinal)
        for value in values.EnumerateArray() {
            let _ = result.Add(value.GetString()!!)
        }
        return result
    }

    internal func Address(event HostEvent) HostEventScope {
        let address = HostEventScope{Type: "global"}
        if let session = event.Session {
            address.Type = "session"
            address.SessionId = session.PublicId
        } else if let connection = event.Connection {
            address.Type = "connection"
            address.ConnectionId = int64(connection.ConnectionId)
        }
        return address
    }

    internal func Encode(event HostEvent) ReadOnlyMemory[uint8] {
        let parameters = HostEventParams{Scope: Address(event), Kind: HostEventParamsKind(event.Kind), Payload: event.Payload}
        let buffer = ArrayBufferWriter[uint8]()
        using let json = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        json.WriteStartObject()
        json.WriteString("jsonrpc", "2.0")
        json.WriteString("method", Method)
        json.WritePropertyName("params")
        JsonSerializer.Serialize(json, parameters, RpcJsonContext.Default.HostEventParams)
        json.WriteEndObject()
        json.Flush()
        return buffer.WrittenMemory
    }
}
