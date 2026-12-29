package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core
import System
import System.Buffers
import System.Collections.Generic
import System.Text.Json

internal class ChatRequestOptions {
    shared {
        internal func Prepare(canonicalRequest JsonElement, chat bool, maxOutputTokens float64?,
                              filteredTools IReadOnlyList[JsonElement]?, model string? = nil,
                              turn TurnLoopConfig? = nil) JsonElement {
            let disableParallel = turn?.AllowMultipleToolCalls == false
            let responseFormat = turn?.ResponseFormat
            if !chat && filteredTools == nil && model == nil && !disableParallel && responseFormat == nil { return canonicalRequest }
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            writer.WriteStartObject()
            for property in canonicalRequest.EnumerateObject() {
                if chat && property.NameEquals("max_tokens") { continue }
                if (model != nil && property.NameEquals("model")) ||
                   (disableParallel && property.NameEquals("parallel_tool_calls")) ||
                   (responseFormat != nil && property.NameEquals("response_format")) { continue }
                if filteredTools != nil && property.NameEquals("tools") {
                    if filteredTools.Count != 0 {
                        writer.WriteStartArray("tools")
                        for tool in filteredTools { writer.WriteRawValue(tool.GetRawText(), skipInputValidation: true) }
                        writer.WriteEndArray()
                    }
                    continue
                }
                if filteredTools?.Count == 0 &&
                    (property.NameEquals("tool_choice") || (chat && property.NameEquals("parallel_tool_calls"))) { continue }
                writer.WritePropertyName(property.Name)
                writer.WriteRawValue(property.Value.GetRawText(), skipInputValidation: true)
            }
            if model != nil { writer.WriteString("model", model) }
            if disableParallel && filteredTools?.Count != 0 { writer.WriteBoolean("parallel_tool_calls", false) }
            if let format = responseFormat {
                writer.WritePropertyName("response_format")
                if format.ValueKind == JsonValueKind.Object && format.TryGetProperty("jsonSchema", out let schema) {
                    writer.WriteStartObject()
                    writer.WriteString("type", "json_schema")
                    writer.WritePropertyName("json_schema")
                    if IsWrappedSchema(schema) {
                        schema.WriteTo(writer)
                    } else {
                        writer.WriteStartObject()
                        writer.WriteString("name", "response")
                        writer.WritePropertyName("schema")
                        schema.WriteTo(writer)
                        writer.WriteEndObject()
                    }
                    writer.WriteEndObject()
                } else { writer.WriteRawValue(format.GetRawText(), skipInputValidation: true) }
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

        private func IsWrappedSchema(value JsonElement) bool ->
            value.ValueKind == JsonValueKind.Object && value.GetPropertyCount() == 3 &&
            value.TryGetProperty("name", out let name) && name.ValueKind == JsonValueKind.String &&
            value.TryGetProperty("strict", out let strict) && strict.ValueKind is (JsonValueKind.True or JsonValueKind.False) &&
            value.TryGetProperty("schema", out let schema) &&
            schema.ValueKind is (JsonValueKind.Object or JsonValueKind.True or JsonValueKind.False)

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
                if oSeries && property.NameEquals("temperature") && ProviderRequestJson.IsOneNumber(property.Value) { continue }
                if oSeries && property.NameEquals("max_tokens") {
                    if !explicitLimit {
                        writer.WritePropertyName("max_completion_tokens")
                        writer.WriteRawValue(property.Value.GetRawText(), skipInputValidation: true)
                    }
                    continue
                }
                writer.WritePropertyName(property.Name)
                if property.NameEquals("messages") && property.Value.ValueKind == JsonValueKind.Array {
                    WriteMessages(writer, property.Value)
                } else { writer.WriteRawValue(property.Value.GetRawText(), skipInputValidation: true) }
            }
            if thinkingOffServer == "ollama" { writer.WriteBoolean("think", false) }
            if thinkingOffServer == "llama-server" {
                let _ = wire.TryGetProperty("chat_template_kwargs", out let value)
                let kwargs = ProviderRequestJson.RewriteMembers(value, []KeyValuePair[string, string?]{
                    KeyValuePair[string, string?]("enable_thinking", "false")
                })
                writer.WritePropertyName("chat_template_kwargs")
                writer.WriteRawValue(kwargs.GetRawText(), skipInputValidation: true)
            }
            writer.WriteEndObject()
            writer.Flush()
            return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
        }

        private func WriteMessages(writer Utf8JsonWriter, messages JsonElement) {
            var needsRepair = false
            for message in messages.EnumerateArray() {
                if NeedsContent(message) {
                    needsRepair = true
                    break
                }
            }
            if !needsRepair {
                writer.WriteRawValue(messages.GetRawText(), skipInputValidation: true)
                return
            }
            let replacement = []KeyValuePair[string, string?]{KeyValuePair[string, string?]("content", "\"\"")}
            writer.WriteStartArray()
            for message in messages.EnumerateArray() {
                let output = if NeedsContent(message) { ProviderRequestJson.RewriteMembers(message, replacement) }
                             else { message }
                writer.WriteRawValue(output.GetRawText(), skipInputValidation: true)
            }
            writer.WriteEndArray()
        }

        private func NeedsContent(message JsonElement) bool ->
            message.ValueKind == JsonValueKind.Object && message.TryGetProperty("role", out let role) &&
            role.ValueKind == JsonValueKind.String && role.ValueEquals("assistant") &&
            (!message.TryGetProperty("content", out let content) || content.ValueKind == JsonValueKind.Null) &&
            (!message.TryGetProperty("tool_calls", out let calls) || calls.ValueKind == JsonValueKind.Null ||
                (calls.ValueKind == JsonValueKind.Array && calls.GetArrayLength() == 0))
    }
}
