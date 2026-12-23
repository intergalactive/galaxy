package Galaxy.Runtime.Core.Providers

import System.Buffers
import System.Collections.Generic
import System.Text
import System.Text.Json

internal shared class ReasoningRequestOptions {
    internal func DisableAnthropicThinking(wire JsonElement) JsonElement {
        var output string? = nil
        if wire.ValueKind == JsonValueKind.Object && wire.TryGetProperty("output_config", out let config) {
            output = if config.ValueKind == JsonValueKind.Object { WithoutMember(config, "effort") }
                     else { config.GetRawText() }
        }
        return ProviderRequestJson.RewriteMembers(wire, []KeyValuePair[string, string?]{
            KeyValuePair[string, string?]("thinking", "{\"type\":\"disabled\"}"),
            KeyValuePair[string, string?]("output_config", output),
            KeyValuePair[string, string?]("reasoning_effort", nil)
        })
    }

    private func WithoutMember(value JsonElement, name string) string? {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        var count = 0
        for property in value.EnumerateObject() {
            if property.NameEquals(name) { continue }
            writer.WritePropertyName(property.Name)
            writer.WriteRawValue(property.Value.GetRawText(), skipInputValidation: true)
            count++
        }
        writer.WriteEndObject()
        writer.Flush()
        return if count == 0 { nil } else { Encoding.UTF8.GetString(buffer.WrittenSpan) }
    }
}
