package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core
import Galaxy.Shared
import System
import System.Buffers
import System.Collections.Generic
import System.Globalization
import System.Text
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
                   ((disableParallel || chat) && property.NameEquals("parallel_tool_calls")) ||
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
            if disableParallel && HasTools(canonicalRequest, filteredTools) { writer.WriteBoolean("parallel_tool_calls", false) }
            if let format = responseFormat {
                writer.WritePropertyName("response_format")
                if format.ValueKind == JsonValueKind.Object && format.TryGetProperty("jsonSchema", out let schema) {
                    writer.WriteStartObject()
                    writer.WriteString("type", "json_schema")
                    writer.WriteStartObject("json_schema")
                    writer.WriteString("name", "response")
                    writer.WritePropertyName("schema")
                    writer.WriteRawValue(schema.GetRawText(), skipInputValidation: true)
                    writer.WriteEndObject()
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

        private func HasTools(canonicalRequest JsonElement, filteredTools IReadOnlyList[JsonElement]?) bool {
            if filteredTools != nil { return filteredTools.Count != 0 }
            return canonicalRequest.TryGetProperty("tools", out let tools) && tools.ValueKind == JsonValueKind.Array &&
                tools.GetArrayLength() != 0
        }

        private func IsOSeries(model string) bool {
            if model.Length < 2 || model[0] != 'o' { return false }
            var i = 1
            while i < model.Length && model[i] >= '0' && model[i] <= '9' { i++ }
            return i > 1 && (i == model.Length || model[i] == '-')
        }

        private let samplingFields []string = []string{"reasoning_effort", "think", "thinking_budget", "temperature", "top_p",
            "frequency_penalty", "presence_penalty", "seed", "stream_options"}

        // Exactly one completion-options branch applies, then the common fields; other members are copied raw.
        internal func FinalizeWireBody(wire JsonElement, behaviorId string, facts ChatCompletionFacts) JsonElement {
            let oSeries = IsOSeries(behaviorId)
            let control = facts.ThinkingControl
            let localOff = facts.Effort == CatalogEffort.None && facts.ServerKind is ("ollama" or "llama-server")
            let effort = if facts.Effort != nil && facts.Effort != CatalogEffort.None { facts.Effort } else { nil }
            let budget = if effort == nil && facts.Effort != CatalogEffort.None && facts.ThinkingBudget > 0 {
                facts.ThinkingBudget
            } else { nil }
            let computed = Dictionary[string, string](StringComparer.Ordinal)
            // A temperature already on the request body is an explicit one; the session setting takes precedence.
            let configured = if let value = facts.Temperature { value.ToString("R", CultureInfo.InvariantCulture) }
                             else if wire.TryGetProperty("temperature", out let given) && given.ValueKind == JsonValueKind.Number {
                                 given.GetRawText()
                             } else { nil }
            var temperature string? = nil
            var kwargs string? = nil
            let dropKwargs = facts.DropTemplateKwargs
            if localOff {
                switch control {
                    case ChatThinkingControl.ReasoningEffort: computed["reasoning_effort"] = "\"none\""
                    case ChatThinkingControl.Think: computed["think"] = "false"
                    case ChatThinkingControl.TemplateKwargs: {
                        let _ = wire.TryGetProperty("chat_template_kwargs", out let value)
                        kwargs = ProviderRequestJson.RewriteMembers(value, []KeyValuePair[string, string?]{
                            KeyValuePair[string, string?]("enable_thinking", "false")
                        }).GetRawText()
                    }
                    default: {}
                }
                temperature = configured
            } else if effort != nil || budget != nil {
                // OpenRouter carries the effort and a manual budget in its own reasoning object.
                if !facts.OpenRouter {
                    if effort != nil { computed["reasoning_effort"] = "\"" + effort.Value.ToString().ToLowerInvariant() + "\"" }
                    else { computed["thinking_budget"] = budget!!.ToString(CultureInfo.InvariantCulture) }
                }
                if configured != nil { temperature = if facts.HostedTemperatureOne { "1" } else { configured } }
            } else if facts.Custom && !facts.ModelId.StartsWith("gpt-4", StringComparison.Ordinal) {
                temperature = configured
            } else {
                temperature = configured ?? "0"
                computed["top_p"] = "0.95"
                computed["frequency_penalty"] = "0"
                computed["presence_penalty"] = "0"
            }
            // O-series models reject a temperature other than their fixed default, so it is left out.
            if let value = temperature {
                if !(oSeries && JsonWholeNumbers.Normalize(value) == "1") { computed["temperature"] = value }
            }
            if let seed = facts.Seed { computed["seed"] = seed.ToString(CultureInfo.InvariantCulture) }
            if facts.Stream && !facts.OpenRouter { computed["stream_options"] = "{\"include_usage\":true}" }
            let replacements = List[KeyValuePair[string, string?]]()
            if wire.TryGetProperty("messages", out let messages) && messages.ValueKind == JsonValueKind.Array {
                if let repaired = RepairMessages(messages) { replacements.Add(KeyValuePair[string, string?]("messages", repaired)) }
            }
            if oSeries && wire.TryGetProperty("max_tokens", out let limit) {
                replacements.Add(KeyValuePair[string, string?]("max_tokens", nil))
                if !wire.TryGetProperty("max_completion_tokens", out _) {
                    replacements.Add(KeyValuePair[string, string?]("max_completion_tokens", limit.GetRawText()))
                }
            }
            if kwargs != nil || dropKwargs { replacements.Add(KeyValuePair[string, string?]("chat_template_kwargs", kwargs)) }
            for name in samplingFields {
                replacements.Add(KeyValuePair[string, string?](name, if computed.TryGetValue(name, out let raw) { raw } else { nil }))
            }
            return ProviderRequestJson.RewriteMembers(wire, replacements.ToArray())
        }

        private func RepairMessages(messages JsonElement) string? {
            var needsRepair = false
            for message in messages.EnumerateArray() {
                if NeedsContent(message) {
                    needsRepair = true
                    break
                }
            }
            if !needsRepair { return nil }
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            WriteMessages(writer, messages)
            writer.Flush()
            return Encoding.UTF8.GetString(buffer.WrittenSpan)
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
