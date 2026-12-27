package Galaxy.Base.Replay

import Galaxy.Base.IO
import System
import System.Globalization
import System.IO
import System.Text
import System.Text.Json

internal shared class RecordingWriter {
    internal func Write(path string, recording Recording) {
        let yaml = StringBuilder("format: 1\n")
        Text(yaml, "", "runtimeVersion", recording.RuntimeVersion)
        if !recording.Models.IsEmpty {
            let _ = yaml.Append("models:\n")
            for model in recording.Models {
                let _ = yaml.Append("  -\n")
                Text(yaml, "    ", "provider", model.Provider)
                Text(yaml, "    ", "id", model.Id)
                if let limits = model.Limits {
                    let _ = yaml.Append("    limits: {")
                    var separator = ""
                    for (key, count) in [](string, int64?){("contextWindow", limits.ContextWindow),
                        ("maxPromptTokens", limits.MaxPromptTokens), ("maxOutputTokens", limits.MaxOutputTokens),
                        ("servedWindow", limits.ServedWindow)} {
                        if count != nil {
                            let _ = yaml.Append(separator).Append(key).Append(": ").Append(Invariant(count.Value))
                            separator = ", "
                        }
                    }
                    let _ = yaml.Append("}\n")
                }
            }
        }
        if !recording.Conversations.IsEmpty {
            let _ = yaml.Append("conversations:\n")
            for conversation in recording.Conversations {
                let _ = yaml.Append("  - messages:")
                if conversation.Messages.IsEmpty { let _ = yaml.Append(" []\n") }
                else { let _ = yaml.Append('\n') }
                for message in conversation.Messages { Message(yaml, message) }
                if let format = conversation.ResponseFormat {
                    let _ = yaml.Append("    responseFormat: ").Append(format.GetRawText()).Append('\n')
                }
                if let error = conversation.Error {
                    let _ = yaml.Append("    error:\n      status: ").Append(Invariant(int64(error.Status))).Append('\n')
                    Text(yaml, "      ", "code", error.Code)
                    Text(yaml, "      ", "message", error.Message)
                    Decimal(yaml, "      ", "retryAfter", error.RetryAfter)
                }
                if conversation.Hold { let _ = yaml.Append("    hold: true\n") }
            }
        }
        let source = yaml.ToString()
        if Encoding.UTF8.GetByteCount(source) > RecordingReader.MaxBytes { throw InvalidDataException("larger than 64 MiB") }
        AtomicFileWriter.Write(path, Encoding.UTF8.GetBytes(source))
    }

    private func Message(yaml StringBuilder, message RecordedMessage) {
        let indent = "        "
        let role = switch message.Role {
            case RecordedRole.System: "system"
            case RecordedRole.User: "user"
            case RecordedRole.Tool: "tool"
            default: "assistant"
        }
        let _ = yaml.Append("      - role: ").Append(role).Append('\n')
        if message.Content != "" { Text(yaml, indent, "content", message.Content) }
        if let origin = message.RelocatedImage {
            let _ = yaml.Append(indent).Append("relocatedImage: {resultIndex: ").Append(Invariant(int64(origin.ResultIndex)))
                .Append(", imageIndex: ").Append(Invariant(int64(origin.ImageIndex))).Append("}\n")
        }
        if !message.ToolCalls.IsEmpty {
            let _ = yaml.Append(indent).Append("toolCalls:\n")
            for call in message.ToolCalls {
                let _ = yaml.Append(indent).Append("  -\n")
                Text(yaml, indent + "    ", "id", call.Id)
                Text(yaml, indent + "    ", "name", call.Name)
                let custom = call.Kind == RecordedToolCallKind.Custom
                Text(yaml, indent + "    ", "arguments", if custom { "{}" } else { call.Payload })
                if custom {
                    Text(yaml, indent + "    ", "type", "custom")
                    Text(yaml, indent + "    ", "input", call.Payload)
                }
            }
        }
        Text(yaml, indent, "toolCallId", message.ToolCallId)
        if let count = message.SourceImageCount {
            let _ = yaml.Append(indent).Append("sourceImageCount: ").Append(Invariant(int64(count))).Append('\n')
        }
        if let interrupted = message.ToolInterrupted {
            let _ = yaml.Append(indent).Append(if interrupted { "toolInterrupted: true\n" } else { "toolInterrupted: false\n" })
        }
        Text(yaml, indent, "reasoning", message.Reasoning)
        if message.FinishReason != RecordedFinishReason.Stop {
            Text(yaml, indent, "finishReason", if message.FinishReason == RecordedFinishReason.Length { "length" } else { "tool_calls" })
        }
        if let usage = message.Usage {
            let _ = yaml.Append(indent).Append("usage:\n")
            for (key, count) in [](string, int64){("inputTokens", usage.InputTokens), ("outputTokens", usage.OutputTokens),
                ("cacheReadTokens", usage.CacheReadTokens), ("cacheWriteTokens", usage.CacheWriteTokens), ("reasoningTokens", usage.ReasoningTokens)} {
                let _ = yaml.Append(indent).Append("  ").Append(key).Append(": ").Append(Invariant(count)).Append('\n')
            }
            Decimal(yaml, indent + "  ", "costUsd", usage.CostUsd)
        }
        if let stamps = message.Stamps {
            let _ = yaml.Append(indent).Append("stamps:\n")
            for (key, value) in [](string, string?){("system", stamps.System), ("tools", stamps.Tools), ("injected", stamps.Injected),
                ("options", stamps.Options), ("model", stamps.Model), ("origin", stamps.Origin), ("wire", stamps.Wire)} {
                Text(yaml, indent + "  ", key, value)
            }
            if stamps == RecordedStamps(nil, nil, nil, nil, nil, nil, nil) {
                yaml.Length -= 1
                let _ = yaml.Append(" {}\n")
            }
        }
    }

    private func Text(yaml StringBuilder, indent string, key string, value string?) {
        if value == nil { return }
        let _ = yaml.Append(indent).Append(key).Append(": ")
        if value.Contains('\n') && LiteralSafe(value) {
            let ending = value.Length - value.TrimEnd('\n').Length
            // Explicit indentation preserves leading spaces in the content.
            let _ = yaml.Append(if ending == 0 { "|2-\n" } else if ending == 1 { "|2\n" } else { "|2+\n" })
            let lines = value.Split('\n')
            let count = if ending == 0 { lines.Length } else { lines.Length - 1 }
            for i in 0 ... count { let _ = yaml.Append(indent).Append("  ").Append(lines[i]).Append('\n') }
        } else {
            let _ = yaml.Append('"').Append(JsonEncodedText.Encode(value).ToString()).Append("\"\n")
        }
    }

    private func LiteralSafe(value string) bool {
        for c in value {
            if (char.IsControl(c) && c != '\t' && c != '\n') || c is '\u2028' or '\u2029' or '\uFEFF' { return false }
        }
        return value.Trim('\n').Length != 0
    }

    private func Invariant(value int64) string -> value.ToString(CultureInfo.InvariantCulture)

    private func Decimal(yaml StringBuilder, indent string, key string, value float64?) {
        if let number = value {
            let _ = yaml.Append(indent).Append(key).Append(": ").Append(number.ToString("R", CultureInfo.InvariantCulture)).Append('\n')
        }
    }
}
