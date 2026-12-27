package Galaxy.Runtime.Core

import System.Buffers
import System.Collections.Generic
import System.Text.Json
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Contracts
import System.Globalization

internal enum RequestStage { Admission, Shutdown, Routing, Session, Finalization }
internal data class RequestRejection(Stage RequestStage, Code int32)

internal shared class RequestAdmission {
    internal func Inactive(number uint32) RequestErrorEnvelope -> RequestErrorEnvelope(RequestErrorCode.ConnectionInactive,
        InterfaceStrings.Format("SX-002", []StringSlot{StringSlot("n", number.ToString(CultureInfo.InvariantCulture))}), nil)

    internal func AuthenticationRequired() RequestErrorEnvelope ->
        RequestErrorEnvelope(RequestErrorCode.AuthenticationRequired, "AUTHENTICATION_REQUIRED", nil)

    internal func CheckToken(connection ConnectionScope, request Request) RequestErrorEnvelope? {
        if request.Method != Handshake.Method {
            return if connection.PassesTokenGate { nil } else { AuthenticationRequired() }
        }
        let args = request.Message.Parameters.GetValueOrDefault()
        let value = if args.ValueKind == JsonValueKind.Object && args.TryGetProperty("token", out let member) {
            member
        } else { default(JsonElement) }
        let token = if value.ValueKind == JsonValueKind.String { value.GetString() } else { nil }
        if !connection.TokenRequired {
            if !(value.ValueKind is JsonValueKind.Undefined or JsonValueKind.String) {
                return RequestErrorEnvelope(RequestErrorCode.InvalidParams, "Invalid params", nil)
            }
            return if String.IsNullOrEmpty(token) { nil } else {
                RequestErrorEnvelope(RequestErrorCode.AuthenticationNotConfigured, "AUTHENTICATION_NOT_CONFIGURED", nil)
            }
        }
        if token != nil && connection.Engine.Token?.Matches(token) == true { return nil }
        return RequestErrorEnvelope(RequestErrorCode.AuthenticationFailed, InterfaceStrings.Format("S02-006"), nil)
    }

    internal func CheckShutdownCaller(connection ConnectionScope) RequestErrorEnvelope? ->
        if connection.PassesShutdownTokenGate { nil } else { AuthenticationRequired() }

    internal func CheckAccess(connection ConnectionScope, route NativeContractRoute?) RequestErrorEnvelope? {
        if route != nil && ((route.Access.LocalAuthority && !connection.HasLocalAuthority) ||
                           (route.Access.NoExtension && connection.IsExtension)) {
            let method = route.WireName
            return RequestErrorEnvelope(RequestErrorCode.LocalAuthorityRequired,
                InterfaceStrings.Format("S02-018", []StringSlot{StringSlot("method", method)}),
                RequestErrorFinalization.StringData("method", method))
        }
        return nil
    }

    internal func CheckExperimental(connection ConnectionScope, route NativeContractRoute, args JsonElement) RequestErrorEnvelope? {
        if connection.IsDirect { return nil }
        let optedIn = if route.WireName == Handshake.Method { Handshake.RequestsOptIn(args) }
            else { connection.HasExperimentalOptIn }
        if !optedIn && route.Stability == "experimental" { return Experimental(route.WireName, nil) }
        if !optedIn {
            if route.WireName is "session.send" or "session.sendAndWait" or "session.sendMessages" {
                if let field = SendRequests.ExperimentalAttachmentField(args, route.WireName == "session.sendMessages") {
                    return Experimental(route.WireName, field)
                }
            }
            if let hit = FindRestricted(route.ParamRules, args, "", connection.Engine.Router, true) {
                return Experimental(route.WireName, hit)
            }
        }
        if let hit = FindRestricted(route.ParamRules, args, "", connection.Engine.Router, false) {
            return RequestErrorEnvelope(RequestErrorCode.InvalidParams, "Invalid params: feature '$hit' is unavailable.",
                RequestErrorFinalization.StringData("feature", hit))
        }
        return nil
    }

    private func FindRestricted(rules IReadOnlyList[NativeParamRule], args JsonElement, path string,
                                router NativeRouter, experimental bool) string? {
        for rule in rules {
            if rule.Each {
                if args.ValueKind == JsonValueKind.Array {
                    for item in args.EnumerateArray() {
                        if let hit = Restricted(rule, item, path, router, experimental) { return hit }
                    }
                }
            } else if let member = rule.Member {
                if args.ValueKind == JsonValueKind.Object && args.TryGetProperty(member, out let value) {
                    let name = if path.Length == 0 { member } else { "$path.$member" }
                    if let hit = Restricted(rule, value, name, router, experimental) { return hit }
                }
            } else if let hit = Restricted(rule, args, path, router, experimental) { return hit }
        }
        return nil
    }

    private func Restricted(rule NativeParamRule, value JsonElement, path string, router NativeRouter,
                            experimental bool) string? {
        if value.ValueKind == JsonValueKind.Undefined { return nil }
        let isNull = value.ValueKind == JsonValueKind.Null
        if (isNull && rule.BranchMatch == NativeParamBranchMatch.NonNull) ||
           (!isNull && rule.BranchMatch == NativeParamBranchMatch.NullOnly) { return nil }
        if let tag = rule.TagKey {
            var actual = value
            if tag.Length > 0 && (value.ValueKind != JsonValueKind.Object || !value.TryGetProperty(tag, out actual)) {
                return nil
            }
            if actual.ValueKind != JsonValueKind.String || actual.GetString() != rule.TagValue { return nil }
        }
        if experimental && rule.Experimental { return path }
        if !experimental && rule.Feature != nil && !router.HasFeature(rule.Feature) { return rule.Feature }
        // Composed rules still apply to this value. Child properties and items require an object or array.
        return FindRestricted(rule.Children, value, path, router, experimental)
    }

    internal func Experimental(method string, field string?) RequestErrorEnvelope {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WriteString("method", method)
        if !string.IsNullOrEmpty(field) { writer.WriteString("field", field) }
        writer.WriteEndObject()
        writer.Flush()
        return RequestErrorEnvelope(RequestErrorCode.ExperimentalNotEnabled, InterfaceStrings.Format("S02-013"),
            JsonElement.Parse(buffer.WrittenSpan))
    }

    internal func CheckShutdown(phase RequestShutdownPhase, connection ConnectionScope, request Request) RequestErrorEnvelope? {
        let error = CheckShutdown(phase, connection, request.Method)
        return if error == nil || connection.MatchesSettlement(request) { nil } else { error }
    }

    internal func CheckShutdown(phase RequestShutdownPhase, connection ConnectionScope, method string) RequestErrorEnvelope? ->
        if phase == RequestShutdownPhase.Running || method == ServerShutdown.Method ||
           (phase == RequestShutdownPhase.Preparing && (method is "session.detach" or "session.destroy" or "status.get")) ||
           (method == "session.detach" && connection.SupervisedHost) { nil } else { ShuttingDown() }

    internal func ShuttingDown() RequestErrorEnvelope ->
        RequestErrorEnvelope(RequestErrorCode.ShuttingDown, "SERVER_SHUTTING_DOWN", nil)

    internal func Unhandled(method string) RequestErrorEnvelope -> RequestErrorEnvelope(RequestErrorCode.MethodNotFound,
        InterfaceStrings.Format("S02-003", []StringSlot{StringSlot("method", method)}), nil)
}
