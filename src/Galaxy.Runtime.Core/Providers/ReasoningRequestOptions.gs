package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core
import System.Collections.Generic
import System.Text.Json

internal shared class ReasoningRequestOptions {
    internal func DisableAnthropicThinking(wire JsonElement) JsonElement {
        var output string? = nil
        if wire.ValueKind == JsonValueKind.Object && wire.TryGetProperty("output_config", out let config) {
            if config.ValueKind == JsonValueKind.Object {
                let filtered = SessionPreparation.WithoutMember(config, "effort")
                if filtered.EnumerateObject().MoveNext() { output = filtered.GetRawText() }
            } else {
                output = config.GetRawText()
            }
        }
        return ProviderRequestJson.RewriteMembers(wire, []KeyValuePair[string, string?]{
            KeyValuePair[string, string?]("thinking", "{\"type\":\"disabled\"}"),
            KeyValuePair[string, string?]("output_config", output),
            KeyValuePair[string, string?]("reasoning_effort", nil)
        })
    }
}
