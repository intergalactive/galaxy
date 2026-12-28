package Galaxy.Runtime.Tools

import Galaxy.Base.Strings
import Galaxy.Shared
import System
import System.Buffers
import System.Buffers.Text
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public data class ToolPhaseMessage(Turn string, CallId string?, Message JsonElement)
public data class ToolPhaseEvent(Type string, Data JsonElement)
public data class ToolResultImagePolicy(SupportsVision bool, MaxBytes int32? = nil,
    Resize Func[JsonElement, JsonElement?]? = nil, SupportedMediaTypes IReadOnlySet[string]? = nil)

// The owner records or enqueues both callbacks synchronously, preserving acceptance order.
public sealed class ToolResultPostProcessing(turnId string, callId string?, model string?, interactionId string?,
    images ToolResultImagePolicy, publishMessage Action[ToolPhaseMessage], publishEvent Action[ToolPhaseEvent],
    rewrite Func[ToolExecutionEnvelope, CancellationToken, Task[ToolResult]]? = nil,
    occurrence Func[ToolCall, string?]? = nil, reset Action? = nil,
    finalize Func[CancellationToken, Task[ToolPhaseFinalization]]? = nil) : IToolPhaseCallbacks {
    private const ImageIntakeLimit int32 = 20 * 1024 * 1024

    public func ResetResponseThrottle() { reset?.Invoke() }

    public async func PostProcessAsync(execution ToolExecutionEnvelope, token CancellationToken) Task[ToolExecutionEnvelope] {
        let native = execution.ToolResult
        let result = if let process = rewrite { await process(execution, token).ConfigureAwait(false) } else { native }
        token.ThrowIfCancellationRequested()
        let binaries = if images.SupportsVision { PrepareImages(result.BinaryResultsForLlm, execution.OriginalCall.Id) }
            else { result.BinaryResultsForLlm }
        let structured = RestoreShellId(native.StructuredContent, result.StructuredContent)
        token.ThrowIfCancellationRequested()
        return execution with { ToolResult = result with { BinaryResultsForLlm = binaries, StructuredContent = structured } }
    }

    public func Deliver(execution ToolExecutionEnvelope) JsonElement? {
        let message = ToolPhaseProjection.Message(execution)
        publishMessage(ToolPhaseMessage(turnId, callId, message))
        let match = occurrence?.Invoke(execution.OriginalCall)
        let complete = ToolPhaseProjection.Complete(execution, model, interactionId, turnId, match)
        publishEvent(ToolPhaseEvent("tool.execution_complete", complete))
        return message
    }

    public func FinalizeAsync(token CancellationToken) Task[ToolPhaseFinalization] ->
        if let finish = finalize { finish(token) }
        else { Task.FromResult(ToolPhaseFinalization(Array.Empty[JsonElement]())) }

    shared {
        internal func Withheld(execution ToolExecutionEnvelope) ToolExecutionEnvelope ->
            execution with { ToolResult = ToolResult(InterfaceStrings.Format(StringKeys.S08_004), ToolResultType.Failure) }
    }

    private func RestoreShellId(original JsonElement?, rewritten JsonElement?) JsonElement? {
        let previous = ToolPhaseProjection.Text(original, "shellId")
        if previous == nil || previous == ToolPhaseProjection.Text(rewritten, "shellId") { return rewritten }
        return ToolPhaseProjection.Build(writer -> {
            writer.WriteStartObject()
            if rewritten?.ValueKind == JsonValueKind.Object {
                for field in rewritten.Value.EnumerateObject() {
                    if !field.NameEquals("shellId") { field.WriteTo(writer) }
                }
            }
            writer.WriteString("shellId", previous)
            writer.WriteEndObject()
        })
    }

    private func PrepareImages(binaries JsonElement?, toolCallId string) JsonElement? {
        if binaries?.ValueKind != JsonValueKind.Array { return binaries }
        var changed List[JsonElement]? = nil
        var index = 0
        for entry in binaries.Value.EnumerateArray() {
            let candidate = PrepareImage(entry, toolCallId)
            if candidate != nil && changed == nil {
                changed = List[JsonElement](binaries.Value.GetArrayLength())
                for prior in 0 ... index { changed.Add(binaries.Value[prior]) }
            }
            changed?.Add(candidate ?? entry)
            index++
        }
        guard let prepared = changed else { return binaries }
        return ToolPhaseProjection.Build(writer -> {
            writer.WriteStartArray()
            for entry in prepared { entry.WriteTo(writer) }
            writer.WriteEndArray()
        })
    }

    private func PrepareImage(entry JsonElement, toolCallId string) JsonElement? {
        let mime = ToolPhaseProjection.Text(entry, "mimeType")
        if mime == nil || !mime.StartsWith("image/", StringComparison.OrdinalIgnoreCase) ||
            ToolPhaseProjection.Text(entry, "omittedReason") != nil { return nil }
        if ToolPhaseProjection.Text(entry, "url") != nil && ToolPhaseProjection.Text(entry, "data") == nil { return nil }
        let bytes = ToolPhaseProjection.Text(entry, "data")
        var length = 0
        let mediaType = mime.ToLowerInvariant()
        let supported = mediaType is ("image/png" or "image/jpeg" or "image/webp" or "image/gif") &&
            (images.SupportedMediaTypes?.Contains(mediaType) ?? true)
        let valid = bytes != nil && Base64.IsValid(bytes, out length) && HasImageSignature(bytes, mediaType)
        let limit = Math.Min(images.MaxBytes ?? ImageIntakeLimit, ImageIntakeLimit)
        if supported && valid && length <= limit { return nil }
        if supported && valid && images.Resize is Func[JsonElement, JsonElement?] resize {
            let resized = resize(entry)
            let data = ToolPhaseProjection.Text(resized, "data")
            let resizedMime = ToolPhaseProjection.Text(resized, "mimeType")
            if data != nil && resizedMime == mime && Base64.IsValid(data, out let size) &&
                size <= limit && HasImageSignature(data, mediaType) {
                LogImage(toolCallId, "Tool result image resized to the model limit.")
                return resized
            }
        }
        let reason string = if !supported { "unsupported_format" } else if !valid { "invalid_data" } else { "too_large" }
        LogImage(toolCallId, "Tool result image withheld: $reason.")
        return ToolPhaseProjection.Build(writer -> ToolPhaseProjection.WriteOmission(writer, entry, length, reason))
    }

    private func HasImageSignature(data string, mime string) bool {
        let header = [12]uint8
        if !Convert.TryFromBase64Chars(data.AsSpan(0, Math.Min(16, data.Length)), header, out let length) { return false }
        return switch mime {
            case "image/png": length >= 8 && header[0] == 137 && header[1] == 80 && header[2] == 78 &&
                header[3] == 71 && header[4] == 13 && header[5] == 10 && header[6] == 26 && header[7] == 10
            case "image/jpeg": length >= 3 && header[0] == 255 && header[1] == 216 && header[2] == 255
            case "image/gif": length >= 6 && header[0] == 71 && header[1] == 73 && header[2] == 70 &&
                header[3] == 56 && (header[4] == 55 || header[4] == 57) && header[5] == 97
            case "image/webp": length == 12 && header[0] == 82 && header[1] == 73 && header[2] == 70 &&
                header[3] == 70 && header[8] == 87 && header[9] == 69 && header[10] == 66 && header[11] == 80
            default: false
        }
    }

    private func LogImage(toolCallId string, text string) {
        publishEvent(ToolPhaseEvent("model.log", ToolPhaseProjection.Build(writer -> {
            writer.WriteStartObject()
            writer.WriteString("toolCallId", toolCallId)
            writer.WriteString("turnId", turnId)
            writer.WriteString("message", text)
            writer.WriteEndObject()
        })))
    }
}

internal shared class ToolPhaseProjection {
    private const InlineBinaryLimit int32 = 10 * 1024 * 1024

    internal func Complete(execution ToolExecutionEnvelope, model string?, interactionId string?,
                           turnId string, occurrence string?) JsonElement -> Build(writer -> {
        let result = execution.ToolResult
        let success = result.ResultType == ToolResultType.Success
        let error = result.Error ?? result.TextResultForLlm
        let call = execution.OriginalCall
        writer.WriteStartObject()
        writer.WriteString("toolCallId", call.Id)
        writer.WriteString("turnId", turnId)
        WriteString(writer, "toolCallOccurrence", occurrence)
        WriteString(writer, "model", model)
        WriteString(writer, "interactionId", interactionId)
        WriteString(writer, "programToolCallId", call.Caller?.CallerId)
        writer.WriteBoolean("success", success)
        if !success {
            writer.WriteStartObject("error")
            writer.WriteString("message", error)
            writer.WriteString("code", result.ResultType.ToString().ToLowerInvariant())
            Write(writer, "remediation", result.Remediation)
            writer.WriteEndObject()
        }
        if success || result.TextResultForLlm != error || result.Contents != nil ||
            result.StructuredContent != nil || result.McpResultMeta != nil || result.ToolReferences?.Count > 0 {
            writer.WriteStartObject("result")
            writer.WriteString("content", result.TextResultForLlm)
            if success {
                writer.WriteString("detailedContent",
                    if call.Input.Name == "skill" { result.TextResultForLlm } else { result.DetailedContent() })
                WriteCompletionBinaries(writer, result.BinaryResultsForLlm)
            }
            Write(writer, "contents", result.Contents)
            Write(writer, "structuredContent", result.StructuredContent)
            Write(writer, "mcpResultMeta", result.McpResultMeta)
            if let references = result.ToolReferences {
                writer.WriteStartArray("toolReferences")
                for name in references { writer.WriteStringValue(name) }
                writer.WriteEndArray()
            }
            writer.WriteEndObject()
        }
        Write(writer, "mcpMeta", result.McpMeta)
        Write(writer, "toolUsage", execution.ToolUsage)
        WriteFileEdits(writer, execution.CommittedFileEdits)
        writer.WriteEndObject()
    })

    internal func Message(execution ToolExecutionEnvelope) JsonElement -> Build(writer -> {
        let call = execution.OriginalCall
        let result = execution.ToolResult
        writer.WriteStartObject()
        writer.WriteString("role", "tool")
        writer.WriteString("tool_call_id", call.Id)
        if let caller = call.Caller {
            writer.WriteStartObject("responses_caller")
            writer.WriteString("type", "program")
            writer.WriteString("callerId", caller.CallerId)
            writer.WriteEndObject()
        }
        if result.ToolReferences is IReadOnlyList[string] references && references.Count != 0 {
            writer.WriteStartArray("content")
            for name in references {
                writer.WriteStartObject()
                writer.WriteString("type", "tool_reference")
                writer.WriteString("tool_name", name)
                writer.WriteEndObject()
            }
            writer.WriteEndArray()
        } else if result.ResultType == ToolResultType.Success &&
            result.BinaryResultsForLlm is JsonElement binaries && binaries.ValueKind == JsonValueKind.Array &&
            binaries.GetArrayLength() != 0 {
            writer.WriteStartArray("content")
            writer.WriteStartObject()
            writer.WriteString("type", "text")
            writer.WriteString("text", result.TextResultForLlm)
            writer.WriteEndObject()
            for entry in binaries.EnumerateArray() { WriteImage(writer, entry) }
            writer.WriteEndArray()
        } else {
            writer.WriteString("content", result.TextResultForLlm)
        }
        writer.WriteEndObject()
    })

    private func WriteImage(writer Utf8JsonWriter, entry JsonElement) {
        let mime = Text(entry, "mimeType")
        if mime == nil || !mime.StartsWith("image/", StringComparison.OrdinalIgnoreCase) ||
            Text(entry, "omittedReason") != nil { return }
        let url = Text(entry, "url")
        let data = Text(entry, "data")
        if url == nil && data == nil { return }
        writer.WriteStartObject()
        writer.WriteString("type", "image_url")
        writer.WriteStartObject("image_url")
        writer.WriteString("url", url ?? "data:$mime;base64,$data")
        WriteString(writer, "description", Text(entry, "description"))
        writer.WriteEndObject()
        writer.WriteEndObject()
    }

    private func WriteFileEdits(writer Utf8JsonWriter, edits IReadOnlyList[ToolFileEdit]?) {
        if edits == nil || edits.Count == 0 { return }
        writer.WriteStartArray("fileEdits")
        for edit in edits {
            let path = edit.After?.Path ?? edit.Before?.Path
            if path == nil { continue }
            writer.WriteStartObject()
            writer.WriteString("path", path)
            writer.WriteString("kind", if edit.Before == nil { "create" } else if edit.After == nil { "delete" } else { "edit" })
            writer.WriteEndObject()
        }
        writer.WriteEndArray()
    }

    private func WriteCompletionBinaries(writer Utf8JsonWriter, binaries JsonElement?) {
        if binaries is not JsonElement entries || entries.ValueKind != JsonValueKind.Array { return }
        writer.WriteStartArray("binaryResultsForLlm")
        for entry in entries.EnumerateArray() {
            if entry.ValueKind != JsonValueKind.Object { continue }
            let data = Text(entry, "data")
            if data != nil && data.Length > InlineBinaryLimit && Base64.IsValid(data, out let size) && size > InlineBinaryLimit {
                WriteOmission(writer, entry, size, "too_large")
            } else { entry.WriteTo(writer) }
        }
        writer.WriteEndArray()
    }

    internal func WriteOmission(writer Utf8JsonWriter, entry JsonElement, length int32, reason string) {
        writer.WriteStartObject()
        for field in entry.EnumerateObject() {
            if !field.NameEquals("data") && !field.NameEquals("byteLength") && !field.NameEquals("omittedReason") {
                field.WriteTo(writer)
            }
        }
        writer.WriteNumber("byteLength", length)
        writer.WriteString("omittedReason", reason)
        writer.WriteEndObject()
    }

    internal func Text(value JsonElement?, name string) string? ->
        if value is JsonElement element && element.ValueKind == JsonValueKind.Object &&
            element.TryGetProperty(name, out let field) && field.ValueKind == JsonValueKind.String { field.GetString() } else { nil }

    internal func Build(write Action[Utf8JsonWriter]) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: JsonNesting.RuntimeLimit})
        write(writer)
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: JsonNesting.RuntimeLimit})
    }

    private func Write(writer Utf8JsonWriter, name string, value JsonElement?) {
        if let element = value {
            writer.WritePropertyName(name)
            element.WriteTo(writer)
        }
    }

    private func WriteString(writer Utf8JsonWriter, name string, value string?) {
        if value != nil { writer.WriteString(name, value) }
    }
}
