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

internal data class StagedAttachmentImage(AssetId string, MimeType string, ByteLength int32, Payload JsonElement)
internal data class StagedAttachmentFiles(Attachments JsonElement, Assets List[StagedAttachmentImage])

internal shared class AttachmentImageStage {
    private const ImageLimit int32 = 3 * 1024 * 1024

    internal func MimeForPath(path string) string? {
        let extension = Path.GetExtension(path).ToLowerInvariant()
        return switch extension {
            case ".png": "image/png"
            case ".jpg" or ".jpeg": "image/jpeg"
            case ".webp": "image/webp"
            case ".gif": "image/gif"
            default: nil
        }
    }

    internal func HasImage(attachments JsonElement?) bool {
        if let items = attachments {
            for attachment in items.EnumerateArray() {
                if ProjectionField.Text(attachment, "mimeType")?.StartsWith("image/", StringComparison.OrdinalIgnoreCase) == true {
                    return true
                }
                if ProjectionField.Text(attachment, "type") == "file" &&
                   MimeForPath(ProjectionField.Text(attachment, "path") ?? "") != nil { return true }
            }
        }
        return false
    }

    internal async func PrepareAsync(attachments JsonElement, localFiles Func[string, IWorkspaceFiles?],
                                    token CancellationToken) Task[StagedAttachmentFiles] {
        let staged = Dictionary[int32, StagedAttachmentImage]()
        for i in 0 ... attachments.GetArrayLength() {
            let item = attachments[i]
            if ProjectionField.Text(item, "type") != "file" || ProjectionField.Text(item, "assetId") != nil { continue }
            let path = ProjectionField.Text(item, "path") ?? ""
            let mime = MimeForPath(path)
            if mime == nil { continue }
            if let line = ProjectionField.Text(item, "taggedFilesEntry") {
                if line != "* " + path { continue }
            }
            token.ThrowIfCancellationRequested()
            if let image = await ReadAsync(localFiles, path, mime, token).ConfigureAwait(false) {
                staged.Add(i, image)
            }
        }
        let assets = List[StagedAttachmentImage](staged.Count)
        if staged.Count == 0 { return StagedAttachmentFiles(attachments, assets) }
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartArray()
        for i in 0 ... attachments.GetArrayLength() {
            let item = attachments[i]
            if staged.TryGetValue(i, out let image) {
                writer.WriteStartObject()
                for field in item.EnumerateObject() {
                    if field.Name is "taggedFilesEntry" or "mimeType" or "byteLength" or "omittedReason" { continue }
                    field.WriteTo(writer)
                }
                writer.WriteString("assetId", image.AssetId)
                writer.WriteString("mimeType", image.MimeType)
                writer.WriteNumber("byteLength", image.ByteLength)
                writer.WriteEndObject()
                assets.Add(image)
            } else { item.WriteTo(writer) }
        }
        writer.WriteEndArray()
        writer.Flush()
        return StagedAttachmentFiles(JsonElement.Parse(buffer.WrittenSpan), assets)
    }

    private async func ReadAsync(localFiles Func[string, IWorkspaceFiles?], path string, mime string,
                                 token CancellationToken) Task[StagedAttachmentImage?] {
        try {
            guard let files = localFiles(path) else { return nil }
            let stat = await files.StatAsync(path, token).ConfigureAwait(false)
            if stat == nil || stat.Kind != WorkspaceEntryKind.File { return nil }
            guard let size = stat.Length else { return nil }
            if size <= 0 || size > ImageLimit { return nil }
            let length = int32(size)
            using let stream = await files.OpenReadAsync(path, token).ConfigureAwait(false)
            // Read at most the stat size plus one byte so a changed file cannot exceed the bound.
            let bytes = [length + 1]uint8
            let read = await stream.ReadAtLeastAsync(bytes.AsMemory(), bytes.Length, false, token).ConfigureAwait(false)
            return if read == length { Encode(bytes.AsSpan(0, length), mime) } else { nil }
        } catch (IOException) { return nil }
          catch (UnauthorizedAccessException) { return nil }
          catch (ArgumentException) { return nil }
          catch (NotSupportedException) { return nil }
    }

    internal func Encode(bytes ReadOnlySpan[uint8], mime string) StagedAttachmentImage {
        let id = "sha256:" + Convert.ToHexStringLower(SHA256.HashData(bytes))
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WriteString("assetId", id)
        writer.WriteString("type", "image")
        writer.WriteString("mimeType", mime)
        writer.WriteNumber("byteLength", bytes.Length)
        writer.WriteBase64String("data", bytes)
        writer.WriteEndObject()
        writer.Flush()
        return StagedAttachmentImage(id, mime, bytes.Length, JsonElement.Parse(buffer.WrittenSpan))
    }
}
