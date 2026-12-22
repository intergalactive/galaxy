package Galaxy.Runtime.Core.Providers

import System.Buffers
import System.Text.Json

internal class ChatRequestOptions {
    shared {
        internal func ApplyOutputLimit(canonicalRequest JsonElement, maxOutputTokens float64?) JsonElement {
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            writer.WriteStartObject()
            for property in canonicalRequest.EnumerateObject() {
                if property.NameEquals("max_tokens") { continue }
                writer.WritePropertyName(property.Name)
                ProviderRequestJson.Write(writer, property.Value)
            }
            if let limit = maxOutputTokens {
                if limit > 0.0 { writer.WriteNumber("max_tokens", limit) }
            }
            writer.WriteEndObject()
            writer.Flush()
            return JsonElement.Parse(buffer.WrittenSpan)
        }
    }
}
