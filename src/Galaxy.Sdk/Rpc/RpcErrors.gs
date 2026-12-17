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
                if payload.ValueKind == JsonValueKind.Object &&
                    payload.TryGetProperty("method", out let method) && method.ValueKind == JsonValueKind.String {
                    if !payload.TryGetProperty("field", out let field) {
                        return ExperimentalNotEnabledException(method.GetString()!!, Array.Empty[string]())
                    }
                    if field.ValueKind == JsonValueKind.String {
                        return ExperimentalNotEnabledException(method.GetString()!!, []string{field.GetString()!!})
                    }
                }
            }
        }
        return GalaxyRpcException(code, message, data)
    }

    // The protocol has no generic timeout code; this deadline is observed by the SDK.
    internal func SendAndWaitTimeout(milliseconds int32 = SdkTimeouts.SendAndWaitMilliseconds) TimeoutException ->
        TimeoutException(SdkErrorMessages.S16012(milliseconds))
}
