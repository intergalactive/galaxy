package Galaxy.Runtime.Tools

import Galaxy.Base.Strings
import Galaxy.Shared
import System
import System.Buffers
import System.Buffers.Text
import System.Collections.Generic
import System.Globalization
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public data class ToolPhaseMessage(Turn string, CallId string?, Message JsonElement)
public data class ToolPhaseEvent(Type string, Data JsonElement)
public data class ToolResultImagePolicy(SupportsVision bool, MaxBytes int32? = nil,
    Resize Func[JsonElement, JsonElement?]? = nil, SupportedMediaTypes IReadOnlySet[string]? = nil)

public data class ToolPhasePublication(Message ToolPhaseMessage, Receipt ToolPhaseEvent)

// The owner records or enqueues the already-admitted pair together.
public sealed class ToolResultPostProcessing(turnId string, callId string?, model string?, interactionId string?,
    images ToolResultImagePolicy, publishResult Action[ToolPhasePublication], publishEvent Action[ToolPhaseEvent],
    rewrite Func[ToolExecutionEnvelope, CancellationToken, Task[ToolResult]]? = nil,
    occurrence Func[ToolCall, string?]? = nil, reset Action? = nil,
    finalize Func[CancellationToken, Task[ToolPhaseFinalization]]? = nil,
    settleAccepted Action[ToolCall, IReadOnlyList[ToolFileEdit]]? = nil,
    publishAsync Func[ToolPhasePublication, Task]? = nil, canonicalCalls bool = false) : IToolPhaseCallbacks {
    private const ImageIntakeLimit int32 = 20 * 1024 * 1024

    public func ResetResponseThrottle() { reset?.Invoke() }

    internal func Settle(execution ToolExecutionEnvelope) {
        settleAccepted?.Invoke(execution.OriginalCall, execution.CommittedFileEdits ?? Array.Empty[ToolFileEdit]())
    }

    // Built-in shaping is bounded; optional rewriting stops on abort and must not expose unfinished output.
    internal func AcceptedProcessingToken(token CancellationToken) CancellationToken ->
        if rewrite == nil { CancellationToken.None } else { token }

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

    public func Deliver(execution ToolExecutionEnvelope) JsonElement? -> Publish(Project(execution))

    internal func Project(execution ToolExecutionEnvelope) ToolPhasePublication {
        let references = UsableReferences(execution.ToolResult.ToolReferences)
        let message = ToolPhaseMessage(turnId, callId, ToolPhaseProjection.Message(execution, references))
        let match = occurrence?.Invoke(execution.OriginalCall)
        let complete = ToolPhaseProjection.Complete(execution, model, interactionId, turnId, match, references, canonicalCalls)
        return ToolPhasePublication(message, ToolPhaseEvent("tool.execution_complete", complete))
    }

    private func UsableReferences(names IReadOnlyList[string]?) IReadOnlyList[string]? {
        if names == nil || names.Count == 0 { return nil }
        let valid = List[string](names.Count)
        for name in names {
            if ToolNames.Validate(name) == ToolNameValidation.Valid { valid.Add(name) }
        }
        return if valid.Count == 0 { nil } else { valid }
    }

    internal func Publish(batch ToolPhasePublication) JsonElement {
        publishResult(batch)
        return batch.Message.Message
    }

    internal async func PublishAsync(batch ToolPhasePublication) Task {
        if let publish = publishAsync { await publish(batch).ConfigureAwait(false) }
        else { publishResult(batch) }
    }

    public func FinalizeAsync(token CancellationToken) Task[ToolPhaseFinalization] ->
        if let finish = finalize { finish(token) }
        else { Task.FromResult(ToolPhaseFinalization(Array.Empty[JsonElement]())) }

    shared {
        private let pngCrcTable []uint32 = CreatePngCrcTable()

        internal func Withheld(execution ToolExecutionEnvelope) ToolExecutionEnvelope ->
            execution with { ToolResult = ToolResult(InterfaceStrings.Format(StringKeys.S08_004), ToolResultType.Failure) }

        private func CreatePngCrcTable() []uint32 {
            let table = [256]uint32
            for i in 0 ... table.Length {
                var crc = uint32(i)
                for _ in 0 ... 8 {
                    crc = (crc >> 1) ^ (if (crc & 1U) != 0U { 0xEDB88320U } else { 0U })
                }
                table[i] = crc
            }
            return table
        }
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
        let mediaType = mime.ToLowerInvariant()
        let supported = mediaType is ("image/png" or "image/jpeg" or "image/webp" or "image/gif") &&
            (images.SupportedMediaTypes?.Contains(mediaType) ?? true)
        let limit = Math.Min(images.MaxBytes ?? ImageIntakeLimit, ImageIntakeLimit)
        let url = ToolPhaseProjection.Text(entry, "url")
        var length = 0
        let reason = if supported { ImageIssue(entry, mediaType, limit, out length) } else { "unsupported_format" }
        if reason == nil { return nil }
        if reason == "too_large" && length <= ImageIntakeLimit && images.Resize is Func[JsonElement, JsonElement?] resize {
            let resized = resize(entry)
            if resized is JsonElement candidate &&
                string.Equals(ToolPhaseProjection.Text(candidate, "mimeType"), mime, StringComparison.OrdinalIgnoreCase) &&
                ToolPhaseProjection.Text(candidate, "omittedReason") == nil &&
                ImageIssue(candidate, mediaType, limit, out let size) == nil && size > 0 {
                LogImage(toolCallId, "Tool result image resized to the model limit.")
                return resized
            }
        }
        LogImage(toolCallId, "Tool result image withheld: $reason.")
        return ToolPhaseProjection.Build(writer -> ToolPhaseProjection.WriteOmission(writer, entry, length, reason,
            omitUrl: url?.StartsWith("data:", StringComparison.OrdinalIgnoreCase) == true))
    }

    private func ImageIssue(entry JsonElement, mime string, limit int32, out length int32) string? {
        length = 0
        let url = ToolPhaseProjection.Text(entry, "url")
        let data = ToolPhaseProjection.Text(entry, "data")
        var encoded ReadOnlySpan[char]
        if url != nil {
            if data != nil { return "invalid_data" }
            if !url.StartsWith("data:", StringComparison.OrdinalIgnoreCase) {
                return if url.Length <= 8192 && Uri.TryCreate(url, UriKind.Absolute, out let address) &&
                    (address.Scheme == Uri.UriSchemeHttps || address.Scheme == Uri.UriSchemeHttp) &&
                    address.Host.Length != 0 && address.UserInfo.Length == 0 { nil } else { "invalid_data" }
            }
            let marker = "data:$mime;base64,"
            if !url.StartsWith(marker, StringComparison.OrdinalIgnoreCase) { return "invalid_data" }
            encoded = url.AsSpan(marker.Length)
        } else if data != nil { encoded = data.AsSpan() }
        else { return "invalid_data" }
        if encoded.Length > ((ImageIntakeLimit + 2) / 3) * 4 {
            length = ImageIntakeLimit + 1
            return "too_large"
        }
        if !Base64.IsValid(encoded, out length) { return "invalid_data" }
        if length > ImageIntakeLimit { return "too_large" }
        let bytes = [length]uint8
        if !Convert.TryFromBase64Chars(encoded, bytes, out _) || !IsFramedImage(bytes, mime) { return "invalid_data" }
        return if length > limit { "too_large" } else { nil }
    }

    private func IsFramedImage(bytes []uint8, mime string) bool {
        let size = bytes.Length
        if size < 14 { return false }
        return switch mime {
            case "image/png": IsPng(bytes)
            case "image/jpeg": bytes[0] == 255 && bytes[1] == 216 && bytes[2] == 255 &&
                bytes[size - 2] == 255 && bytes[size - 1] == 217 && IsJpegScan(bytes)
            case "image/gif": bytes[0] == 71 && bytes[1] == 73 && bytes[2] == 70 &&
                bytes[3] == 56 && (bytes[4] == 55 || bytes[4] == 57) && bytes[5] == 97 &&
                (bytes[6] != 0 || bytes[7] != 0) && (bytes[8] != 0 || bytes[9] != 0) && IsGif(bytes)
            case "image/webp": IsWebP(bytes)
            default: false
        }
    }

    private func IsPng(bytes []uint8) bool {
        if bytes[0] != 137 || bytes[1] != 80 || bytes[2] != 78 || bytes[3] != 71 ||
            bytes[4] != 13 || bytes[5] != 10 || bytes[6] != 26 || bytes[7] != 10 { return false }
        var index = 8
        var hasData = false
        while index <= bytes.Length - 12 {
            let length = Big32(bytes, index)
            if length > uint32(bytes.Length - index - 12) { return false }
            let tag = Little32(bytes, index + 4)
            if index == 8 && (tag != 0x52444849U || length != 13U) { return false }
            let checksum = index + 8 + int32(length)
            var crc = uint32.MaxValue
            // PNG checksums cover the chunk type and payload, not the length.
            for offset in index + 4 ... checksum {
                crc = (crc >> 8) ^ pngCrcTable[int32((crc ^ uint32(bytes[offset])) & 255U)]
            }
            if (crc ^ uint32.MaxValue) != Big32(bytes, checksum) { return false }
            if tag == 0x54414449U && length != 0U { hasData = true }
            if tag == 0x444E4549U { return hasData && length == 0U && index + 12 == bytes.Length }
            index += int32(length) + 12
        }
        return false
    }

    private func IsJpegScan(bytes []uint8) bool {
        var index = 2
        var frame = false
        while index < bytes.Length - 4 && bytes[index] == 255 {
            while index < bytes.Length - 4 && bytes[index] == 255 { index++ }
            let marker = bytes[index]
            let size = int32(bytes[index + 1]) * 256 + int32(bytes[index + 2])
            if size < 2 || size > bytes.Length - index - 3 { return false }
            if marker == 218 { return frame && size >= 6 && index + size + 1 < bytes.Length - 2 }
            if marker >= 192 && marker <= 207 && marker is not (196 or 200 or 204) { frame = size >= 8 }
            index += size + 1
        }
        return false
    }

    private func IsGif(bytes []uint8) bool {
        var index = 13
        if (bytes[10] & 128) != 0 { index += 3 * (2 << (bytes[10] & 7)) }
        var frame = false
        while index < bytes.Length {
            let tag = bytes[index++]
            if tag == 59 { return frame && index == bytes.Length }
            if tag == 44 {
                if index + 9 >= bytes.Length { return false }
                let flags = bytes[index + 8]
                index += 9
                if (flags & 128) != 0 { index += 3 * (2 << (flags & 7)) }
                if index + 1 >= bytes.Length || bytes[index] < 2 || bytes[index] > 8 || bytes[index + 1] == 0 { return false }
                frame = true
            } else if tag != 33 { return false }
            index++
            while index < bytes.Length && bytes[index] != 0 { index += 1 + bytes[index] }
            index++
        }
        return false
    }

    private func IsWebP(bytes []uint8) bool {
        if Little32(bytes, 0) != 0x46464952U || Little32(bytes, 4) != uint32(bytes.Length - 8) ||
            Little32(bytes, 8) != 0x50424557U { return false }
        var index = 12
        var image = false
        while index <= bytes.Length - 8 {
            let tag = Little32(bytes, index)
            let length = Little32(bytes, index + 4)
            if length > uint32(bytes.Length - index - 8) { return false }
            if (tag == 0x20385056U && length >= 10U) || (tag == 0x4C385056U && length >= 5U) ||
                (tag == 0x464D4E41U && length > 16U) { image = true }
            index += 8 + int32(length + (length & 1U))
        }
        return image && index == bytes.Length
    }

    private func Little32(bytes []uint8, index int32) uint32 ->
        uint32(bytes[index]) | uint32(bytes[index + 1]) << 8 | uint32(bytes[index + 2]) << 16 | uint32(bytes[index + 3]) << 24

    private func Big32(bytes []uint8, index int32) uint32 ->
        uint32(bytes[index]) << 24 | uint32(bytes[index + 1]) << 16 | uint32(bytes[index + 2]) << 8 | uint32(bytes[index + 3])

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
    private const InlinePdfLimit int32 = 32 * 1024 * 1024

    internal func Complete(execution ToolExecutionEnvelope, model string?, interactionId string?,
                           turnId string, occurrence string?, references IReadOnlyList[string]?,
                           canonicalCall bool) JsonElement -> Build(writer -> {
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
        if canonicalCall { WriteCaller(writer, call.Caller) }
        else { WriteString(writer, "programToolCallId", call.Caller?.CallerId) }
        writer.WriteBoolean("success", success)
        if !success {
            writer.WriteStartObject("error")
            WriteBackendText(writer, "message", error)
            writer.WriteString("code", result.ResultType.ToString().ToLowerInvariant())
            Write(writer, "remediation", result.Remediation)
            writer.WriteEndObject()
        }
        if success || result.TextResultForLlm != error || result.Contents != nil ||
            result.StructuredContent != nil || result.McpResultMeta != nil || references != nil || result.SessionLog != nil {
            writer.WriteStartObject("result")
            WriteBackendText(writer, "content", result.TextResultForLlm)
            if success {
                WriteBackendText(writer, "detailedContent",
                    if call.Input.Name == "skill" { result.TextResultForLlm } else { result.DetailedContent() })
                WriteCompletionBinaries(writer, result.BinaryResultsForLlm)
            } else if let sessionLog = result.SessionLog {
                WriteBackendText(writer, "detailedContent", sessionLog)
            }
            Write(writer, "contents", result.Contents)
            Write(writer, "structuredContent", result.StructuredContent)
            Write(writer, "mcpResultMeta", result.McpResultMeta)
            if references != nil {
                writer.WriteStartArray("toolReferences")
                for name in references { WriteBackendText(writer, nil, name) }
                writer.WriteEndArray()
            }
            writer.WriteEndObject()
        }
        Write(writer, "mcpMeta", result.McpMeta)
        Write(writer, "toolUsage", execution.ToolUsage)
        WriteFileEdits(writer, execution.CommittedFileEdits)
        writer.WriteEndObject()
    })

    internal func Message(execution ToolExecutionEnvelope, references IReadOnlyList[string]?) JsonElement -> Build(writer -> {
        let call = execution.OriginalCall
        let result = execution.ToolResult
        writer.WriteStartObject()
        writer.WriteString("role", "tool")
        writer.WriteString("tool_call_id", call.Id)
        WriteCaller(writer, call.Caller)
        if references != nil {
            writer.WriteStartArray("content")
            for name in references {
                writer.WriteStartObject()
                writer.WriteString("type", "tool_reference")
                WriteBackendText(writer, "tool_name", name)
                writer.WriteEndObject()
            }
            writer.WriteEndArray()
        } else if result.ResultType == ToolResultType.Success &&
            result.BinaryResultsForLlm is JsonElement binaries && binaries.ValueKind == JsonValueKind.Array &&
            binaries.GetArrayLength() != 0 {
            writer.WriteStartArray("content")
            writer.WriteStartObject()
            writer.WriteString("type", "text")
            WriteBackendText(writer, "text", result.TextResultForLlm)
            writer.WriteEndObject()
            for entry in binaries.EnumerateArray() { WriteImage(writer, entry) }
            writer.WriteEndArray()
        } else {
            WriteBackendText(writer, "content", result.TextResultForLlm)
        }
        writer.WriteEndObject()
    })

    private func WriteCaller(writer Utf8JsonWriter, caller ProgramCaller?) {
        if caller != nil {
            writer.WriteStartObject("responses_caller")
            writer.WriteString("type", "program")
            writer.WriteString("callerId", caller.CallerId)
            writer.WriteEndObject()
        }
    }

    private func WriteBackendText(writer Utf8JsonWriter, name string?, value string) {
        if name != nil { writer.WritePropertyName(name) }
        var index = 0
        while index < value.Length {
            let unit = value[index]
            if char.IsHighSurrogate(unit) && index + 1 < value.Length && char.IsLowSurrogate(value[index + 1]) {
                index += 2
                continue
            }
            if char.IsSurrogate(unit) {
                let raw = StringBuilder().Append('"')
                for item in value {
                    let _ = raw.Append("\\u").Append(int32(item).ToString("X4", CultureInfo.InvariantCulture))
                }
                let _ = raw.Append('"')
                writer.WriteRawValue(raw.ToString(), true)
                return
            }
            index++
        }
        writer.WriteStringValue(value)
    }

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
            let url = Text(entry, "url")
            var inline = false
            let data = if url != nil && url.StartsWith("data:", StringComparison.OrdinalIgnoreCase) {
                inline = true
                url.AsSpan(url.IndexOf(',') + 1)
            } else { (Text(entry, "data") ?? "").AsSpan() }
            let limit = if Text(entry, "type") == "resource" &&
                string.Equals(Text(entry, "mimeType"), "application/pdf", StringComparison.OrdinalIgnoreCase) {
                InlinePdfLimit
            } else { InlineBinaryLimit }
            if data.Length > limit && Base64.IsValid(data, out let size) && size > limit {
                WriteOmission(writer, entry, size, "too_large", omitUrl: inline)
            } else { entry.WriteTo(writer) }
        }
        writer.WriteEndArray()
    }

    internal func WriteOmission(writer Utf8JsonWriter, entry JsonElement, length int32, reason string, omitUrl bool = false) {
        writer.WriteStartObject()
        for field in entry.EnumerateObject() {
            if !field.NameEquals("data") && !field.NameEquals("byteLength") && !field.NameEquals("omittedReason") &&
                (!omitUrl || !field.NameEquals("url")) {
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
