package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core.Events
import System
import System.Buffers
import System.Collections.Generic
import System.Text.Json
import System.Text.Json.Nodes

internal class ChatRequestOptions {
    shared {
        internal func Prepare(canonicalRequest JsonElement, chat bool, maxOutputTokens float64?,
                              allowedTools IReadOnlySet[string]?) JsonElement {
            if !chat && allowedTools == nil { return canonicalRequest }
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            let tools = List[JsonElement]()
            let filter = allowedTools != nil && canonicalRequest.TryGetProperty("tools", out let definitions) &&
                definitions.ValueKind == JsonValueKind.Array
            if filter && allowedTools != nil {
                for tool in definitions.EnumerateArray() {
                    if let name = ToolName(tool) {
                        if allowedTools.Contains(name) { tools.Add(tool) }
                    }
                }
            }
            writer.WriteStartObject()
            for property in canonicalRequest.EnumerateObject() {
                if chat && property.NameEquals("max_tokens") { continue }
                if filter && property.NameEquals("tools") {
                    if tools.Count != 0 {
                        writer.WriteStartArray("tools")
                        for tool in tools { ProviderRequestJson.Write(writer, tool) }
                        writer.WriteEndArray()
                    }
                    continue
                }
                if filter && property.NameEquals("tool_choice") {
                    let name = ToolName(property.Value)
                    if tools.Count == 0 || (name != nil && allowedTools?.Contains(name) != true) { continue }
                }
                if chat && filter && tools.Count == 0 && property.NameEquals("parallel_tool_calls") { continue }
                writer.WritePropertyName(property.Name)
                writer.WriteRawValue(property.Value.GetRawText(), skipInputValidation: true)
            }
            if chat {
                if let limit = maxOutputTokens {
                    if limit > 0.0 { writer.WriteNumber("max_tokens", limit) }
                }
            }
            writer.WriteEndObject()
            writer.Flush()
            return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
        }

        private func IsOSeries(model string) bool {
            if model.Length < 2 || model[0] != 'o' { return false }
            var i = 1
            while i < model.Length && model[i] >= '0' && model[i] <= '9' { i++ }
            return i > 1 && (i == model.Length || model[i] == '-')
        }

        internal func FinalizeWireBody(wire JsonElement, behaviorId string, thinkingOff bool, serverKind string?) JsonElement {
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            let oSeries = IsOSeries(behaviorId)
            let explicitLimit = wire.TryGetProperty("max_completion_tokens", out _)
            let thinkingOffServer = if thinkingOff { serverKind } else { nil }
            writer.WriteStartObject()
            for property in wire.EnumerateObject() {
                if (property.NameEquals("reasoning_effort") && (thinkingOff ||
                    (property.Value.ValueKind == JsonValueKind.String && property.Value.ValueEquals("none")))) ||
                    (thinkingOffServer == "ollama" && property.NameEquals("think")) ||
                    (thinkingOffServer == "llama-server" && property.NameEquals("chat_template_kwargs")) { continue }
                if oSeries && property.NameEquals("temperature") && property.Value.ValueKind == JsonValueKind.Number &&
                    property.Value.TryGetDouble(out let temperature) && temperature == 1.0 { continue }
                if oSeries && property.NameEquals("max_tokens") {
                    if !explicitLimit {
                        writer.WritePropertyName("max_completion_tokens")
                        ProviderRequestJson.Write(writer, property.Value)
                    }
                } else if property.NameEquals("messages") && property.Value.ValueKind == JsonValueKind.Array {
                    writer.WriteStartArray("messages")
                    for message in property.Value.EnumerateArray() { WriteMessage(writer, message) }
                    writer.WriteEndArray()
                } else {
                    writer.WritePropertyName(property.Name)
                    writer.WriteRawValue(property.Value.GetRawText(), skipInputValidation: true)
                }
            }
            if thinkingOffServer == "ollama" { writer.WriteBoolean("think", false) }
            if thinkingOffServer == "llama-server" {
                let kwargs = if wire.TryGetProperty("chat_template_kwargs", out let value) &&
                    value.ValueKind == JsonValueKind.Object { JsonObject.Create(value) ?? JsonObject() } else { JsonObject() }
                kwargs["enable_thinking"] = JsonValue.Create(false)
                writer.WritePropertyName("chat_template_kwargs")
                kwargs.WriteTo(writer)
            }
            writer.WriteEndObject()
            writer.Flush()
            return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
        }

        private func WriteMessage(writer Utf8JsonWriter, message JsonElement) {
            if message.ValueKind != JsonValueKind.Object || !message.TryGetProperty("role", out let role) ||
                role.ValueKind != JsonValueKind.String || !role.ValueEquals("assistant") ||
                (message.TryGetProperty("content", out let content) && content.ValueKind != JsonValueKind.Null) ||
                (message.TryGetProperty("tool_calls", out let calls) && calls.ValueKind != JsonValueKind.Null &&
                    (calls.ValueKind != JsonValueKind.Array || calls.GetArrayLength() != 0)) {
                writer.WriteRawValue(message.GetRawText(), skipInputValidation: true)
                return
            }
            writer.WriteStartObject()
            for property in message.EnumerateObject() {
                if property.NameEquals("content") { continue }
                writer.WritePropertyName(property.Name)
                writer.WriteRawValue(property.Value.GetRawText(), skipInputValidation: true)
            }
            writer.WriteString("content", "")
            writer.WriteEndObject()
        }

        private func ToolName(tool JsonElement) string? {
            if tool.ValueKind != JsonValueKind.Object { return nil }
            var shape = tool
            if tool.TryGetProperty("function", out let function) { shape = function }
            else if tool.TryGetProperty("custom", out let custom) { shape = custom }
            return if shape.ValueKind == JsonValueKind.Object && shape.TryGetProperty("name", out let name) &&
                name.ValueKind == JsonValueKind.String { name.GetString() } else { nil }
        }
    }
}
