package Galaxy.Runtime.Core.Providers

import System.Buffers
import System.Text.Json
import System.Text.Json.Nodes

internal shared class ResponsesRequestOptions {
    internal func Apply(wire JsonElement, client string?, capabilities ModelClientCapabilities,
                        verbosity string?, hostedWebSearch bool) JsonElement {
        if client is not (ClientKind.Responses or ClientKind.WebSocketResponses) { return wire }
        let profileText = capabilities.ResponsesTextOptions
        let search = hostedWebSearch && capabilities.AllowsHostedWebSearch(client)
        if profileText == nil && verbosity == nil && !search { return wire }
        let body = JsonNode.Parse(wire.GetRawText())!!.AsObject()
        if profileText != nil || verbosity != nil {
            let text = if let options = profileText { JsonNode.Parse(options.GetRawText())!!.AsObject() }
                       else { JsonObject() }
            if body["text"] is JsonObject {
                for item in body["text"]!!.AsObject() {
                    if !text.ContainsKey(item.Key) || item.Key == "format" {
                        text[item.Key] = item.Value?.DeepClone()
                    }
                }
            }
            if verbosity != nil { text["verbosity"] = JsonValue.Create(verbosity) }
            body["text"] = text
        }
        let tools JsonElement? = if wire.TryGetProperty("tools", out let existing) { existing } else { nil }
        return ProviderRequestJson.FinishOptions(body, if search { WithHostedSearch(tools) } else { tools })
    }

    private func WithHostedSearch(tools JsonElement?) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartArray()
        if let existing = tools {
            if existing.ValueKind == JsonValueKind.Array {
                for item in existing.EnumerateArray() {
                    if item.ValueKind == JsonValueKind.Object && item.TryGetProperty("type", out let typeValue) &&
                        typeValue.ValueKind == JsonValueKind.String && typeValue.ValueEquals("web_search") { return existing }
                    writer.WriteRawValue(item.GetRawText(), skipInputValidation: true)
                }
            }
        }
        writer.WriteRawValue("{\"type\":\"web_search\"}", skipInputValidation: true)
        writer.WriteEndArray()
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan)
    }
}
