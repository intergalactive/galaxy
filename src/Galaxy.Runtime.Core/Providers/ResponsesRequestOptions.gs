package Galaxy.Runtime.Core.Providers

import System
import System.Buffers
import System.Collections.Generic
import System.Text
import Galaxy.Runtime.Core.Events
import System.Text.Json

internal shared class ResponsesRequestOptions {
    internal func Apply(wire JsonElement, client string?, capabilities ModelClientCapabilities,
                        verbosity string?, hostedWebSearch bool) JsonElement {
        if client is not (ClientKind.Responses or ClientKind.WebSocketResponses) { return wire }
        let profileText = capabilities.ResponsesTextOptions
        let search = hostedWebSearch && capabilities.AllowsHostedWebSearch(client)
        if profileText == nil && verbosity == nil && !search { return wire }
        let replacements = List[KeyValuePair[string, string?]]()
        if profileText != nil || verbosity != nil {
            replacements.Add(KeyValuePair[string, string?]("text", TextOptions(wire, profileText, verbosity)))
        }
        if search {
            let tools JsonElement? = if wire.TryGetProperty("tools", out let existing) { existing } else { nil }
            replacements.Add(KeyValuePair[string, string?]("tools", WithHostedSearch(tools).GetRawText()))
        }
        return ProviderRequestJson.RewriteMembers(wire, replacements.ToArray())
    }

    // Profile options come first; request values win except over profile keys other than format.
    private func TextOptions(wire JsonElement, profileText JsonElement?, verbosity string?) string {
        let names = List[string]()
        let values = Dictionary[string, string](StringComparer.Ordinal)
        if let options = profileText {
            for item in options.EnumerateObject() {
                if values.TryAdd(item.Name, item.Value.GetRawText()) { names.Add(item.Name) }
            }
        }
        if wire.TryGetProperty("text", out let requested) && requested.ValueKind == JsonValueKind.Object {
            for item in requested.EnumerateObject() {
                if !values.ContainsKey(item.Name) { names.Add(item.Name) }
                else if item.Name != "format" { continue }
                values[item.Name] = item.Value.GetRawText()
            }
        }
        if let selected = verbosity {
            if !values.ContainsKey("verbosity") { names.Add("verbosity") }
            let encoded = ArrayBufferWriter[uint8]()
            using let valueWriter = Utf8JsonWriter(encoded)
            valueWriter.WriteStringValue(selected)
            valueWriter.Flush()
            values["verbosity"] = Encoding.UTF8.GetString(encoded.WrittenSpan)
        }
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        for name in names {
            writer.WritePropertyName(name)
            writer.WriteRawValue(values[name], skipInputValidation: true)
        }
        writer.WriteEndObject()
        writer.Flush()
        return Encoding.UTF8.GetString(buffer.WrittenSpan)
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
        return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
    }
}
