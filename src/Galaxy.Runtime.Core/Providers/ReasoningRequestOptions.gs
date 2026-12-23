package Galaxy.Runtime.Core.Providers

import System.Buffers
import System.Text.Json
import System.Text.Json.Nodes

internal shared class ReasoningRequestOptions {
    internal func DisableAnthropicThinking(wire JsonElement) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        for property in wire.EnumerateObject() {
            if property.Name is ("thinking" or "reasoning_effort") { continue }
            if property.NameEquals("output_config") && property.Value.ValueKind == JsonValueKind.Object {
                let output = JsonObject.Create(property.Value)!!
                let _ = output.Remove("effort")
                if output.Count != 0 {
                    writer.WritePropertyName("output_config")
                    output.WriteTo(writer)
                }
            } else {
                writer.WritePropertyName(property.Name)
                AnthropicResponse.Raw(writer, property.Value)
            }
        }
        writer.WriteStartObject("thinking")
        writer.WriteString("type", "disabled")
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan)
    }
}
