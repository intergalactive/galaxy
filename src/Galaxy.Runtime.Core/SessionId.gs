package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import System
import System.Text.Json

internal data class SessionDeleteFailure(success bool, error string)

internal shared class SessionId {
    internal func IsValid(value string?) bool {
        if String.IsNullOrEmpty(value) { return false }
        for c in value {
            if !(c >= 'A' && c <= 'Z') && !(c >= 'a' && c <= 'z') &&
               !(c >= '0' && c <= '9') && c != '_' && c != '-' {
                return false
            }
        }
        return true
    }

    internal func Mint() string -> Guid.NewGuid().ToString("D")

    internal func ForCreate(parameters JsonElement) string {
        if parameters.ValueKind != JsonValueKind.Object ||
           !parameters.TryGetProperty("sessionId", out let binding) || binding.ValueKind == JsonValueKind.Null {
            return Mint()
        }
        if binding.ValueKind == JsonValueKind.String {
            let id = ReadString(binding)
            if id.Length == 0 { return Mint() }
            if IsValid(id) { return id }
            throw StructuredRequestException(InvalidCreate(id))
        }
        throw StructuredRequestException(InvalidCreate(binding.GetRawText()))
    }

    internal func ReadString(binding JsonElement) string {
        try { return binding.GetString()!! }
        catch (InvalidOperationException) { return binding.GetRawText() }
    }

    internal func InvalidCreate(value string) RequestErrorEnvelope ->
        RequestErrorEnvelope(RequestErrorCode.InvalidParams,
            InterfaceStrings.Format("S04-001", []StringSlot{StringSlot("id", value)}), nil)

    internal func ValidateDelete(value string?) SessionDeleteFailure? ->
        if IsValid(value) { nil } else { SessionDeleteFailure(false, InterfaceStrings.Format("SX-007", 1)) }
}
