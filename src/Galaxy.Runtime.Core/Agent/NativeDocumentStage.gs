package Galaxy.Runtime.Core

import Galaxy.Runtime.Core.Events
import System
import System.Buffers
import System.Collections.Generic
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks

// Versions are opaque within one target and must change when its file is replaced or modified.
internal data class DocumentFileVersion(Version string, Kind WorkspaceEntryKind, ByteLength int64?,
    MimeType string? = nil, ResolvedPath string? = nil)

internal interface IVersionedDocumentRead : IDisposable {
    prop Content Stream { get; }
    func InspectAsync(token CancellationToken) ValueTask[DocumentFileVersion?];
}

internal interface IVersionedDocumentFiles {
    func InspectAsync(path string, token CancellationToken) ValueTask[DocumentFileVersion?];
    func OpenReadAsync(path string, expected DocumentFileVersion, token CancellationToken) ValueTask[IVersionedDocumentRead];
}

// A bound target must supply a policy check for its resolved file version.
internal data class NativeDocumentAccess(Files IVersionedDocumentFiles? = nil, Denied bool = false,
    AuthorizeVersion Func[DocumentFileVersion, CancellationToken, ValueTask[bool?]]? = nil)
internal data class PreparedNativeDocuments(Attachments JsonElement?, FallbackPaths List[string])

internal sealed class NativeDocumentStage(
    authorize Func[string, CancellationToken, ValueTask[NativeDocumentAccess]]? = nil,
    maxExpandedBytes int64 = EventCoreLimits.PendingDeliveryBytes,
    readInlineLimit Func[int32?]? = nil) {
    shared {
        private const MaxBytes int32 = 10 * 1024 * 1024
    }
    private data class FileOutcome(MimeType string? = nil, AssetId string? = nil, ByteLength int32 = 0,
        ExpandedBytes int32 = 0, Denied bool = false)

    internal async func PrepareAsync(attachments JsonElement?, supported List[string],
        record Func[StagedAttachmentAsset, Task], token CancellationToken) Task[PreparedNativeDocuments] {
        let fallbacks = List[string]()
        guard let items = attachments else { return PreparedNativeDocuments(nil, fallbacks) }
        let native = HashSet[string](supported, StringComparer.OrdinalIgnoreCase)
        let paths = Dictionary[string, FileOutcome](StringComparer.Ordinal)
        let seen = HashSet[string](StringComparer.Ordinal)
        let uploaded = HashSet[string](StringComparer.Ordinal)
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: EventCoreLimits.RecordNesting})
        var remaining = maxExpandedBytes
        var changed = false
        writer.WriteStartArray()
        for item in items.EnumerateArray() {
            let path = ProjectionField.Text(item, "path")
            if ProjectionField.Text(item, "type") != "file" || string.IsNullOrEmpty(path) ||
                ProjectionField.Text(item, "assetId") != nil {
                item.WriteTo(writer)
                continue
            }
            let hint = if path.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase) { "application/pdf" } else { nil }
            let frozen = ProjectionField.Text(item, "taggedFilesEntry")
            let denied = frozen == AttachmentIntake.DeniedFileLine(path)
            let ranged = ProjectionField.Member(item, "lineRange").ValueKind == JsonValueKind.Object
            var outcome = FileOutcome(hint)
            if !denied && !ranged && native.Count != 0 {
                if !paths.TryGetValue(path, out var cached) {
                    cached = await StageFileAsync(path, hint, native, remaining, record, token).ConfigureAwait(false)
                    paths.Add(path, cached)
                }
                outcome = cached
                if outcome.AssetId != nil {
                    // Externalization expands each reference, even when the durable asset is shared.
                    let size = outcome.ExpandedBytes
                    if size <= remaining { remaining -= size }
                    else { outcome = FileOutcome(outcome.MimeType) }
                }
            }
            let document = hint != nil || (if let mime = outcome.MimeType {
                native.Contains(mime) || NativeDocumentDetector.Available(mime)
            } else { false })
            if outcome.AssetId != nil { let _ = uploaded.Add(path) }
            else if document && seen.Add(path) { fallbacks.Add(path) }

            if outcome.Denied || outcome.AssetId != nil || (document && frozen == nil) {
                changed = true
                WriteOutcome(writer, item, path, outcome)
            } else { item.WriteTo(writer) }
        }
        // Frozen occurrences stay path-only even when another occurrence uploads the same document.
        let _ = fallbacks.RemoveAll(path -> uploaded.Contains(path))
        if !changed { return PreparedNativeDocuments(attachments, fallbacks) }
        writer.WriteEndArray()
        writer.Flush()
        return PreparedNativeDocuments(JsonElement.Parse(buffer.WrittenSpan,
            JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting}), fallbacks)
    }

    private async func StageFileAsync(path string, hint string?, supported HashSet[string],
        remaining int64, record Func[StagedAttachmentAsset, Task], token CancellationToken) Task[FileOutcome] {
        let fallback = FileOutcome(hint)
        guard let resolve = authorize else { return fallback }
        var candidate = fallback
        var asset StagedAttachmentAsset
        var expanded int32
        try {
            let access = await resolve(path, token).ConfigureAwait(false)
            if access.Denied { return FileOutcome(hint, Denied: true) }
            guard let files = access.Files, let permit = access.AuthorizeVersion else { return fallback }
            let before = await files.InspectAsync(path, token).ConfigureAwait(false)
            if before == nil || before.Kind != WorkspaceEntryKind.File || string.IsNullOrEmpty(before.Version) { return fallback }
            let mime = if string.IsNullOrWhiteSpace(before.MimeType) { hint } else { before.MimeType.Trim().ToLowerInvariant() }
            candidate = FileOutcome(mime)
            if mime == nil || !supported.Contains(mime) || !NativeDocumentDetector.Available(mime) { return candidate }
            guard let length = before.ByteLength else { return candidate }
            if length <= 0 || length > Math.Min(MaxBytes, readInlineLimit?.Invoke() ?? MaxBytes) { return candidate }
            let allowed = await permit(before, token).ConfigureAwait(false)
            if allowed != true { return FileOutcome(mime, Denied: allowed == false) }
            if 4 * ((length + 2) / 3) > remaining { return candidate }
            using let handle = await files.OpenReadAsync(path, before, token).ConfigureAwait(false)
            let opened = await handle.InspectAsync(token).ConfigureAwait(false)
            if !Matches(before, opened) { return candidate }
            let size = int32(length)
            let bytes = [size + 1]uint8
            let read = await handle.Content.ReadAtLeastAsync(bytes.AsMemory(), bytes.Length, false, token).ConfigureAwait(false)
            if read != size { return candidate }
            let after = await handle.InspectAsync(token).ConfigureAwait(false)
            if !Matches(before, after) { return candidate }
            let finalPath = await files.InspectAsync(path, token).ConfigureAwait(false)
            if !Matches(before, finalPath) || !NativeDocumentDetector.Verify(mime, bytes.AsSpan(0, size)) { return candidate }
            asset = StagedAttachmentAsset.Encode(bytes.AsSpan(0, size), mime, "resource")
            // Match the live externalizer's JSON encoding, including escaped base64 characters.
            expanded = JsonEncodedText.Encode(asset.Payload.GetProperty("data").GetString()!!).EncodedUtf8Bytes.Length
            if expanded > remaining { return candidate }
        } catch (UnauthorizedAccessException) { return FileOutcome(candidate.MimeType, Denied: true) }
          catch (IOException) { return candidate }
          catch (ArgumentException) { return candidate }
          catch (NotSupportedException) { return candidate }
        token.ThrowIfCancellationRequested()
        await record(asset).ConfigureAwait(false)
        return FileOutcome(asset.MimeType, asset.AssetId, asset.ByteLength, expanded)
    }

    private func Matches(expected DocumentFileVersion, actual DocumentFileVersion?) bool ->
        actual != nil && actual.Kind == WorkspaceEntryKind.File && actual.Version == expected.Version &&
            actual.ByteLength == expected.ByteLength && actual.ResolvedPath == expected.ResolvedPath &&
            string.Equals(actual.MimeType, expected.MimeType, StringComparison.OrdinalIgnoreCase)

    private func WriteOutcome(writer Utf8JsonWriter, item JsonElement, path string, outcome FileOutcome) {
        writer.WriteStartObject()
        for field in item.EnumerateObject() {
            if field.Name is "taggedFilesEntry" or "assetId" or "mimeType" or "byteLength" or "data" or "assetData" { continue }
            field.WriteTo(writer)
        }
        if let id = outcome.AssetId {
            writer.WriteString("assetId", id)
            writer.WriteString("mimeType", outcome.MimeType)
            writer.WriteNumber("byteLength", outcome.ByteLength)
        } else {
            writer.WriteString("taggedFilesEntry", if outcome.Denied { AttachmentIntake.DeniedFileLine(path) }
                else { AttachmentIntake.PathLine(path) })
        }
        writer.WriteEndObject()
    }
}
