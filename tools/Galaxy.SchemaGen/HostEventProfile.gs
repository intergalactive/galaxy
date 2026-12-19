package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Text.Json

// Keep raw scope/payload projection local to the reviewed host notification.
// The general authoring profile still rejects these conditional assertion forms.
internal shared class HostEventProfile {
    internal const Params string = "/clientGlobal/host.event/params"
    private const Scope string = "/definitions/HostEventScope"
    private const Global string = "/definitions/HostEventGlobalScope"
    private const Session string = "/definitions/HostEventSessionScope"
    private const Connection string = "/definitions/HostEventConnectionScope"

    private let scopeShape JsonElement = JsonElement.Parse(
        "{\"oneOf\":[{\"$$ref\":\"#$Global\"},{\"$$ref\":\"#$Session\"},{\"$$ref\":\"#$Connection\"}]}")
    private let globalShape JsonElement = Arm("global", "", "")
    private let sessionShape JsonElement = Arm("session", "sessionId", "{\"$$ref\":\"#/definitions/SessionId\"}")
    private let connectionShape JsonElement = Arm("connection", "connectionId",
        "{\"type\":\"integer\",\"minimum\":1,\"maximum\":4294967295}")
    private let payloadAssertions JsonElement = JsonElement.Parse(
        "[{\"if\":{\"properties\":{\"kind\":{\"const\":\"log\"}}}," +
        "\"then\":{\"properties\":{\"payload\":{\"$$ref\":\"#/definitions/RuntimeLogRecord\"}}}}," +
        "{\"if\":{\"properties\":{\"kind\":{\"enum\":[\"remote_pairing_request\",\"ahp_pairing_request\"]}}}," +
        "\"then\":{\"properties\":{\"scope\":{\"$$ref\":\"#$Connection\"},\"payload\":{\"type\":\"object\"," +
        "\"required\":[\"pairingId\",\"requestId\",\"clientName\",\"remoteAddress\"],\"properties\":{" +
        "\"pairingId\":{\"type\":\"string\"},\"requestId\":{\"type\":\"string\"},\"clientName\":{\"type\":\"string\"}," +
        "\"clientInfo\":{\"type\":\"object\"},\"remoteAddress\":{\"type\":\"string\"}}}}}}," +
        "{\"if\":{\"properties\":{\"kind\":{\"const\":\"remote_pairing_request\"}}}," +
        "\"then\":{\"properties\":{\"payload\":{\"required\":[\"clientInfo\"]}}}}," +
        "{\"if\":{\"properties\":{\"kind\":{\"const\":\"pairing_offer_closed\"}}}," +
        "\"then\":{\"properties\":{\"scope\":{\"$$ref\":\"#$Connection\"},\"payload\":{\"type\":\"object\"," +
        "\"required\":[\"pairingId\",\"state\"],\"properties\":{\"pairingId\":{\"type\":\"string\"}," +
        "\"state\":{\"const\":\"cancelled\"}}}}}}]")

    private func Arm(tag string, key string, member string) JsonElement {
        let required = if key == "" { "[\"type\"]" } else { "[\"$key\",\"type\"]" }
        let extra = if key == "" { "" } else { ",\"$key\":$member" }
        return JsonElement.Parse("{\"type\":\"object\",\"required\":$required,\"additionalProperties\":false," +
            "\"properties\":{\"type\":{\"const\":\"$tag\"}$extra}}")
    }

    internal func Owns(path string) bool {
        for root in []string{Params, Scope, Global, Session, Connection} {
            if path == "api.schema.json#$root" { return true }
        }
        return false
    }

    internal func IsScope(path string) bool -> path == "api.schema.json#$Scope"

    internal func Check(node JsonElement, location string) string? {
        let path = location.Substring("api.schema.json#".Length)
        let expected = switch path {
            case Scope: scopeShape
            case Global: globalShape
            case Session: sessionShape
            case Connection: connectionShape
            default: default(JsonElement)
        }
        if expected.ValueKind != JsonValueKind.Undefined {
            return GenerationProfile.AssertionDifference(expected, GenerationProfile.AssertionShape(node, true), location)
        }
        if path != Params { return nil }
        let shaped = GenerationProfile.AssertionShape(node, true)
        let members = Field(shaped, "properties")
        let kind = Field(members, "kind")
        let values = Field(kind, "enum")
        if values.ValueKind != JsonValueKind.Array || values.GetArrayLength() == 0 ||
           Field(kind, "type").ValueKind != JsonValueKind.String || Field(kind, "type").GetString() != "string" {
            return "$location/properties/kind"
        }
        let kinds = HashSet[string](StringComparer.Ordinal)
        for value in values.EnumerateArray() {
            if value.ValueKind != JsonValueKind.String || !kinds.Add(value.GetString()!!) {
                return "$location/properties/kind/enum"
            }
        }
        for required in []string{"log", "remote_pairing_request", "ahp_pairing_request", "pairing_offer_closed"} {
            if !kinds.Contains(required) { return "$location/properties/kind/enum" }
        }
        let expectedParams = JsonElement.Parse(
            "{\"type\":\"object\",\"required\":[\"kind\",\"payload\",\"scope\"],\"additionalProperties\":false," +
            "\"properties\":{\"scope\":{\"$$ref\":\"#$Scope\"},\"kind\":{\"type\":\"string\",\"enum\":" +
            values.GetRawText() + "},\"payload\":{\"x-raw-json\":true}},\"allOf\":" + payloadAssertions.GetRawText() + "}")
        return GenerationProfile.AssertionDifference(GenerationProfile.AssertionShape(expectedParams, true), shaped, location)
    }
}
