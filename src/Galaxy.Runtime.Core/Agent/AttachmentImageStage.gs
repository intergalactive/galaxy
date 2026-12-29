package Galaxy.Runtime.Core

import Galaxy.Runtime.Core.Events
import System
import System.Buffers
import System.Collections.Generic
import System.IO
import System.Security.Cryptography
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class StagedAttachmentAsset(AssetId string, MimeType string, ByteLength int32, Payload JsonElement) {
    shared {
        internal func Encode(bytes ReadOnlySpan[uint8], mime string, kind string) StagedAttachmentAsset {
            let id = "sha256:" + Convert.ToHexStringLower(SHA256.HashData(bytes))
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            writer.WriteStartObject()
            writer.WriteString("assetId", id)
            writer.WriteString("type", kind)
            writer.WriteString("mimeType", mime)
            writer.WriteNumber("byteLength", bytes.Length)
            writer.WriteBase64String("data", bytes)
            writer.WriteEndObject()
            writer.Flush()
            return StagedAttachmentAsset(id, mime, bytes.Length, JsonElement.Parse(buffer.WrittenSpan))
        }
    }
}
internal data class StagedAttachmentFiles(Attachments JsonElement, HasImage bool)

internal shared class AttachmentImageStage {
    private const ImageLimit int32 = 3 * 1024 * 1024
    private const MessageReadLimit int32 = 2 * (ImageLimit + 1)
    private const ImagePathLimit int32 = 16
    private const OmissionPathLimit int32 = 16

    private sealed class ReadBudget {
        internal var Remaining int32 = MessageReadLimit
    }

    private data class ImageReference(AssetId string?, MimeType string, ByteLength int32, OmittedReason string? = nil)

    internal func MimeForPath(path string) string? {
        let extension = Path.GetExtension(path).ToLowerInvariant()
        return switch extension {
            case ".png": "image/png"
            case ".jpg" or ".jpeg": "image/jpeg"
            case ".webp": "image/webp"
            case ".gif": "image/gif"
            case ".avif": "image/avif"
            case ".bmp": "image/bmp"
            case ".heic": "image/heic"
            case ".heif": "image/heif"
            case ".ico": "image/vnd.microsoft.icon"
            case ".jp2": "image/jp2"
            case ".jxl": "image/jxl"
            case ".svg" or ".svgz": "image/svg+xml"
            case ".tif" or ".tiff": "image/tiff"
            default: nil
        }
    }

    // The resolver must authorize attachment reads on the resolved member before returning its execution seam.
    internal async func PrepareAsync(attachments JsonElement, authorizedFiles Func[string, IWorkspaceFiles?],
                                    record Func[StagedAttachmentAsset, Task],
                                    token CancellationToken) Task[StagedAttachmentFiles] {
        let images = Dictionary[string, ImageReference?](StringComparer.Ordinal)
        let omissions = Dictionary[string, ImageReference?](StringComparer.Ordinal)
        let budget = ReadBudget()
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: EventCoreLimits.RecordNesting})
        var hasImage = false
        var changed = false
        writer.WriteStartArray()
        for item in attachments.EnumerateArray() {
            let path = ProjectionField.Text(item, "path") ?? ""
            let line = ProjectionField.Text(item, "taggedFilesEntry")
            let prefix = AttachmentIntake.PathLine(path)
            let mime = if ProjectionField.Text(item, "type") == "file" && ProjectionField.Text(item, "assetId") == nil &&
                ProjectionField.Member(item, "lineRange").ValueKind != JsonValueKind.Object &&
                (line == nil || line == prefix || AttachmentIntake.HasLargeFileLine(line, prefix)) { MimeForPath(path) } else { nil }
            if mime != nil {
                let supported = IsSupported(mime)
                let paths = if supported { images } else { omissions }
                let limit = if supported { ImagePathLimit } else { OmissionPathLimit }
                if !paths.TryGetValue(path, out var reference) && paths.Count < limit {
                    token.ThrowIfCancellationRequested()
                    reference = await StageFileAsync(authorizedFiles, record, budget, path, mime, supported, token).ConfigureAwait(false)
                    paths.Add(path, reference)
                }
                if reference != nil {
                    changed = true
                    hasImage = hasImage || reference.AssetId != nil
                    WriteReference(writer, item, reference)
                    continue
                }
            }
            item.WriteTo(writer)
        }
        if !changed { return StagedAttachmentFiles(attachments, false) }
        writer.WriteEndArray()
        writer.Flush()
        return StagedAttachmentFiles(JsonElement.Parse(buffer.WrittenSpan,
            JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting}), hasImage)
    }

    private func IsSupported(mime string) bool -> mime is "image/png" or "image/jpeg" or "image/webp" or "image/gif"

    private func WriteReference(writer Utf8JsonWriter, item JsonElement, reference ImageReference) {
        writer.WriteStartObject()
        for field in item.EnumerateObject() {
            if (field.Name is "mimeType" or "byteLength" or "omittedReason") ||
                (field.Name == "taggedFilesEntry" && reference.AssetId != nil) { continue }
            field.WriteTo(writer)
        }
        if let id = reference.AssetId {
            writer.WriteString("assetId", id)
            writer.WriteNumber("byteLength", reference.ByteLength)
        }
        if let reason = reference.OmittedReason { writer.WriteString("omittedReason", reason) }
        writer.WriteString("mimeType", reference.MimeType)
        writer.WriteEndObject()
    }

    private async func StageFileAsync(authorizedFiles Func[string, IWorkspaceFiles?],
        record Func[StagedAttachmentAsset, Task], budget ReadBudget, path string, mime string, supported bool,
        token CancellationToken) Task[ImageReference?] {
        var image StagedAttachmentAsset
        try {
            guard let files = authorizedFiles(path) else { return nil }
            let stat = await files.StatAsync(path, token).ConfigureAwait(false)
            if stat == nil || stat.Kind != WorkspaceEntryKind.File { return nil }
            if !supported {
                return ImageReference(nil, mime, 0, "unsupported_format")
            }
            guard let size = stat.Length else { return nil }
            if size <= 0 { return nil }
            if size > ImageLimit { return ImageReference(nil, mime, 0, "too_large") }
            let length = int32(size)
            if length + 1 > budget.Remaining { return ImageReference(nil, mime, 0, "staging_budget") }
            budget.Remaining -= length + 1
            using let stream = await files.OpenReadAsync(path, token).ConfigureAwait(false)
            // Read at most the stat size plus one byte so a changed file cannot exceed the bound.
            let bytes = [length + 1]uint8
            let read = await stream.ReadAtLeastAsync(bytes.AsMemory(), bytes.Length, false, token).ConfigureAwait(false)
            if read > ImageLimit { return ImageReference(nil, mime, 0, "too_large") }
            if read != length { return nil }
            image = StagedAttachmentAsset.Encode(bytes.AsSpan(0, length), mime, "image")
        } catch (IOException) { return nil }
          catch (UnauthorizedAccessException) { return nil }
          catch (ArgumentException) { return nil }
          catch (NotSupportedException) { return nil }
        await record(image).ConfigureAwait(false)
        return ImageReference(image.AssetId, image.MimeType, image.ByteLength)
    }

}
