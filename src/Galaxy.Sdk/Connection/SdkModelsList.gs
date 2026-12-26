package Galaxy.Sdk

import Galaxy.Contracts
import System
import System.IO
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Tasks

internal sealed class SdkModelsList {
    private let gate SemaphoreSlim = SemaphoreSlim(1)
    private var snapshot JsonElement

    internal async func ReadAsync(rpc SdkRpcRequests, onListModels Func[CancellationToken, Task[ModelsListResult]]?,
                                  token CancellationToken) Task[ModelsListResult] {
        await gate.WaitAsync(token).ConfigureAwait(false)
        try {
            let type = RpcJsonContext.Default.ModelsListResult
            if snapshot.ValueKind == JsonValueKind.Undefined {
                var result ModelsListResult
                if onListModels != nil {
                    result = await onListModels.Invoke(token).ConfigureAwait(false)
                } else {
                    let parameters = JsonSerializer.SerializeToElement(ModelsListParams(), RpcJsonContext.Default.ModelsListParams)
                    let reply = await rpc.CallAsync("models.list", parameters, token).ConfigureAwait(false)
                    result = reply.Deserialize(type) ?? throw GalaxyProtocolException("The models.list response was null.")
                }
                let copy = JsonSerializer.SerializeToElement(result, type).Deserialize(type)!!
                if let models = copy.Models {
                    for model in models { Normalize(model) }
                }
                snapshot = JsonSerializer.SerializeToElement(copy, type)
            }
            return snapshot.Deserialize(type)!!
        } finally { let _ = gate.Release() }
    }

    private func Normalize(model Model) {
        let raw = model.Capabilities
        let capabilities = raw.ValueKind == JsonValueKind.Object ? JsonNode.Parse(raw.GetRawText()) as JsonObject : JsonObject()
        if capabilities == nil { return }
        if capabilities["supports"] == nil { capabilities["supports"] = JsonObject() }
        if capabilities["limits"] == nil { capabilities["limits"] = JsonObject() }
        if let limits = capabilities["limits"] as JsonObject {
            if limits["max_context_window_tokens"] == nil { limits["max_context_window_tokens"] = JsonValue.Create(0) }
        }
        using let buffer = MemoryStream()
        using let writer = Utf8JsonWriter(buffer)
        capabilities.WriteTo(writer)
        writer.Flush()
        using let document = JsonDocument.Parse(buffer.ToArray())
        model.Capabilities = document.RootElement.Clone()
    }
}
