package Galaxy.Runtime.Core.Providers

import System.Text.Json
import System.Text.Json.Nodes

internal shared class ReasoningRequestOptions {
    internal func DisableAnthropicThinking(wire JsonElement) JsonElement {
        let body = JsonObject.Create(wire) ?? JsonObject()
        body["thinking"] = JsonObject.Create(JsonElement.Parse("{\"type\":\"disabled\"}"))
        if body["output_config"] is JsonObject output {
            let _ = output.Remove("effort")
            if output.Count == 0 { let _ = body.Remove("output_config") }
        }
        let _ = body.Remove("reasoning_effort")
        return ProviderRequestJson.FinishOptions(body, if wire.TryGetProperty("tools", out let tools) { tools } else { nil })
    }
}
