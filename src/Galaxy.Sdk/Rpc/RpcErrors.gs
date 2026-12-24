package Galaxy.Sdk

import System
import System.Text.Json
import System.Threading

internal shared class RpcErrors {
    internal func FromResponse(
        code int32, message string, data JsonElement? = nil, cancellationToken CancellationToken? = nil
    ) Exception {
        if code == -32800 {
            return OperationCanceledException(message, cancellationToken ?? CancellationToken.None)
        }
        if code == -32020 {
            if let payload = data {
                if let experimental = TryMapExperimental(payload) {
                    return experimental
                }
            }
        }
        return GalaxyRpcException(code, message, data)
    }

    private func TryMapExperimental(payload JsonElement) ExperimentalNotEnabledException? {
        guard let rawMethod = SdkJsonMembers.FindLast(payload, "method") else { return nil }
        guard let method = DecodeString(rawMethod) else { return nil }
        guard let rawField = SdkJsonMembers.FindLast(payload, "field") else {
            return ExperimentalNotEnabledException(method, Array.Empty[string]())
        }
        guard let field = DecodeString(rawField) else { return nil }
        return ExperimentalNotEnabledException(method, []string{field})
    }

    private func DecodeString(value JsonElement) string? {
        if value.ValueKind != JsonValueKind.String {
            return nil
        }
        try {
            return value.GetString()
        } catch (InvalidOperationException) {
            // JSON can parse successfully but contain an unpaired surrogate in a string token.
            return nil
        }
    }

    internal func ReadStack(payload JsonElement) string? {
        guard let stack = SdkJsonMembers.FindLast(payload, "stack") else { return nil }
        return DecodeString(stack)
    }

    // The protocol has no generic timeout code; this deadline is observed by the SDK.
    internal func SendAndWaitTimeout(milliseconds int32 = SdkTimeouts.SendAndWaitMilliseconds) TimeoutException ->
        TimeoutException(SdkErrorMessages.S16012(milliseconds))
}
