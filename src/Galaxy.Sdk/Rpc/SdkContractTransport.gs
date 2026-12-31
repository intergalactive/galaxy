package Galaxy.Sdk

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

// Adapts the generated proxies to the SDK request engine. A proxy cancels by notifying
// $/cancelRequest with its own id; the engine then sends the wire cancel for the real request.
internal class SdkContractTransport : IContractRpcTransport {
    private let gate object = Object()
    private let pending Dictionary[string, CancellationTokenSource] = Dictionary[string, CancellationTokenSource](StringComparer.Ordinal)
    private let dispatch Func[string, JsonElement?, string?, CancellationToken, Task[JsonElement]]

    internal init(dispatch Func[string, JsonElement?, string?, CancellationToken, Task[JsonElement]]) {
        this.dispatch = dispatch
    }

    public func RequestAsync(id string, method string, parameters JsonElement) Task[JsonElement] {
        let cancellation = CancellationTokenSource()
        lock gate { pending[id] = cancellation }
        let payload JsonElement? = if parameters.ValueKind == JsonValueKind.Undefined { nil } else { parameters }
        return FinishAsync(id, cancellation, method, payload)
    }

    private async func FinishAsync(id string, cancellation CancellationTokenSource, method string,
                                  payload JsonElement?) Task[JsonElement] {
        try {
            let feature = ContractMetadataTable.LookupIncoming(method)?.Feature
            return await dispatch.Invoke(method, payload, feature == "core" ? nil : feature, cancellation.Token)
                .ConfigureAwait(false)
        } finally {
            lock gate {
                if pending.TryGetValue(id, out let current) && Object.ReferenceEquals(current, cancellation) {
                    let _ = pending.Remove(id)
                }
                cancellation.Dispose()
            }
        }
    }

    public func Notify(method string, parameters JsonElement) {
        if method != "$/cancelRequest" { throw NotSupportedException("The SDK proxy transport sends only requests.") }
        guard let id = ReadId(parameters) else { return }
        lock gate {
            // Cancelling under the gate keeps the source alive; the engine only schedules the wire cancel.
            if pending.TryGetValue(id, out let cancellation) { cancellation.Cancel() }
        }
    }

    public func Register(method string, sessionId string?, callback Func[JsonElement, CancellationToken, Task[JsonElement]]) {
        throw NotSupportedException("The SDK proxy transport does not register callbacks.")
    }

    private func ReadId(parameters JsonElement) string? {
        if parameters.ValueKind != JsonValueKind.Object { return nil }
        if !parameters.TryGetProperty("id", out let id) || id.ValueKind != JsonValueKind.String { return nil }
        try { return id.GetString() } catch (InvalidOperationException) { return nil }
    }
}
