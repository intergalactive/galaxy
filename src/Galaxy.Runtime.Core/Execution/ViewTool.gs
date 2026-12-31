package Galaxy.Runtime.Core

import Galaxy.Base.IO
import Galaxy.Base.Strings
import Galaxy.Base.Tools
import Galaxy.Runtime.Core.Events
import Galaxy.Shared
import System
import System.Buffers
import System.Collections.Generic
import System.Diagnostics
import System.Globalization
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class ViewReadPermission(Path string, Intention string, ToolCallId string) {
    internal prop Kind string -> "read"
}

internal sealed class ViewTool(cwd string?, tempDir string, filesForPath Func[string, IWorkspaceFiles],
    authorize Func[ViewReadPermission, CancellationToken, Task[bool]], policy LargeOutputPolicy,
    nativePdf bool, remainingTokens int64, estimateTokens Func[string, int64]) {
    internal const MiB int32 = 1024 * 1024
    internal const HardFileLimit int32 = 10 * MiB
    private const MaxRangedFileBytes int32 = 1024 * MiB

    internal async func InvokeAsync(call TurnToolCall, token CancellationToken) Task[TurnToolEffect] {
        SetKind("unknown")
        var args JsonElement
        try {
            args = ToolArgumentJson.Parse(call.Input)
            if call.Custom || args.ValueKind != JsonValueKind.Object { return Failure("Invalid view arguments.") }
            args = ToolArgumentJson.Normalize("view", args)
        } catch (JsonException) { return Failure("Invalid view arguments.") }
        var path string
        var force = false
        var selection ViewRange? = nil
        try {
            if !args.TryGetProperty("path", out let input) || input.ValueKind != JsonValueKind.String ||
               input.GetString() is not string raw || raw.Length == 0 || raw.Contains('\0') {
                return Failure(InterfaceStrings.Format(StringKeys.S08_174))
            }
            path = Resolve(raw)
            if args.TryGetProperty("forceReadLargeFiles", out let flag) {
                if flag.ValueKind is not (JsonValueKind.True or JsonValueKind.False) {
                    return Failure("forceReadLargeFiles must be a boolean.")
                }
                force = flag.GetBoolean()
            }
            if args.TryGetProperty("view_range", out let rawRange) {
                let (parsed, error) = ParseRange(rawRange)
                if error != nil { return Failure(error) }
                selection = parsed
            }
        } catch (ArgumentException) {
            return Failure(InterfaceStrings.Format(StringKeys.S08_174))
        } catch (InvalidOperationException) {
            return Failure(InterfaceStrings.Format(StringKeys.S08_174))
        } catch (WorkspaceNetworkPathException) {
            return Failure(InterfaceStrings.Format(StringKeys.S08_172))
        }

        let label = if Path.EndsInDirectorySeparator(path) { "List directory: " } else { "Read file: " }
        let approval = authorize(ViewReadPermission(path, label + path, call.Id), token)
        if !await approval.ConfigureAwait(false) { return Denied() }
        return await TryViewAsync(path, label, call.Id, selection, force, token).ConfigureAwait(false)
    }

    private async func TryViewAsync(path string, label string, callId string, selection ViewRange?, force bool,
                                    token CancellationToken) Task[TurnToolEffect] {
        try {
            let pending = ViewApprovedAsync(path, label, callId, selection, force, token)
            return await pending.ConfigureAwait(false)
        } catch (FileNotFoundException) {
            return Missing(path)
        } catch (DirectoryNotFoundException) {
            return Missing(path)
        } catch (UnauthorizedAccessException) {
            return Failure("Cannot view $path: EACCES.")
        } catch (WorkspaceNetworkPathException) {
            return Failure(InterfaceStrings.Format(StringKeys.S08_172))
        } catch (error IOException) {
            return Failure("Cannot view $path: ${ErrorName(error)}.")
        }
    }

    private async func ViewApprovedAsync(path string, label string, callId string, selection ViewRange?, force bool,
                                         token CancellationToken) Task[TurnToolEffect] {
        var files = filesForPath(path)
        let resolving = CanonicalAsync(files, path, token)
        let physical = await resolving.ConfigureAwait(false)
        if !string.Equals(physical, Path.TrimEndingDirectorySeparator(path), StringComparison.Ordinal) {
            let approval = authorize(ViewReadPermission(physical, label + physical, callId), token)
            if !await approval.ConfigureAwait(false) { return Denied() }
            files = filesForPath(physical)
        }
        let inspecting = files.StatAsync(physical, token)
        guard let stat = await inspecting.ConfigureAwait(false) else { return Missing(path) }
        if stat.Kind == WorkspaceEntryKind.Directory {
            SetKind("directory")
            let listing = DirectoryAsync(files, physical, path, token)
            return await listing.ConfigureAwait(false)
        }
        if stat.Kind != WorkspaceEntryKind.File { return Failure("Path $path is not a regular file or directory.") }
        SetKind("file")
        let reading = FileAsync(files, physical, path, stat.Length, selection, force, token)
        return await reading.ConfigureAwait(false)
    }

    private func Resolve(path string) string {
        var expanded = path
        let windows = OperatingSystem.IsWindows()
        for prefix in []string{"$" + "{TMPDIR}", "$" + "TMPDIR"} {
            if path == prefix {
                expanded = tempDir
                break
            }
            if path.StartsWith(prefix, StringComparison.Ordinal) && path.Length > prefix.Length &&
               (path[prefix.Length] == '/' || (windows && path[prefix.Length] == '\\')) {
                expanded = Path.Join(tempDir, path.Substring(prefix.Length + 1).TrimStart('/', if windows { '\\' } else { '/' }))
                break
            }
        }
        if IsNetwork(expanded) { throw WorkspaceNetworkPathException() }
        if Path.IsPathFullyQualified(expanded) { return expanded }
        return Path.Join(cwd ?? throw ArgumentException("No session working directory."), expanded)
    }

    private async func CanonicalAsync(files IWorkspaceFiles, path string, token CancellationToken) Task[string] {
        if let local = files as IWorkspaceLocalPaths {
            return await local.RealPathWithoutNetworkAsync(path, token).ConfigureAwait(false) ??
                throw WorkspaceNetworkPathException()
        }
        let canonical = await files.RealPathAsync(path, token).ConfigureAwait(false)
        if IsNetwork(canonical) { throw WorkspaceNetworkPathException() }
        return canonical
    }

    private async func DirectoryAsync(files IWorkspaceFiles, physical string, path string, token CancellationToken)
        Task[TurnToolEffect] {
        let entries = await files.ListAsync(physical, token).ConfigureAwait(false)
        let names = List[string]()
        var size = 0L
        for entry in entries {
            token.ThrowIfCancellationRequested()
            if entry.StartsWith('.') { continue }
            size += Encoding.UTF8.GetByteCount(entry) + (if names.Count == 0 { 0 } else { 1 })
            names.Add(entry)
            if size > HardFileLimit {
                return Failure(InterfaceStrings.Format("S08-034", []StringSlot{
                    StringSlot("x.y", Megabytes(size)), Number("m", 10), Number("n", names.Count)
                }))
            }
        }
        if size > policy.ThresholdBytes {
            return Success(InterfaceStrings.Format("S08-033", []StringSlot{
                StringSlot("size", LargeOutputMessage.FormatSize(size)), Number("n", names.Count),
                StringSlot("JSON-quoted path", JsonQuote(path))
            }))
        }
        names.Sort(StringComparer.Ordinal)
        let text = string.Join("\n", names)
        return Success(text, Log(path, text))
    }

    private async func FileAsync(files IWorkspaceFiles, physical string, path string, size int64?, selection ViewRange?,
                                  force bool, token CancellationToken) Task[TurnToolEffect] {
        let extension = Path.GetExtension(path).ToLowerInvariant()
        let mime = ImageMime(extension)
        let hard = if selection == nil { HardFileLimit } else { MaxRangedFileBytes }
        if extension != ".pdf" && mime == nil {
            if size > hard { return TooLarge(size.Value, hard, selection != nil) }
            if size is int64 len && Guidance(len, selection, force) is TurnToolEffect guidance { return guidance }
        }
        let opening = OpenAsync(files, physical, token)
        using let input = await opening.ConfigureAwait(false)
        let length = if input.CanSeek { Math.Max(input.Length, size ?? 0L) } else { size ?? 0L }
        let reading = ReadOpenedAsync(input, length, path, selection, force, hard, mime, extension == ".pdf", token)
        return await reading.ConfigureAwait(false)
    }

    private func ReadOpenedAsync(input Stream, length int64, path string, selection ViewRange?, force bool,
                                 hard int32, mime string?, pdf bool, token CancellationToken) Task[TurnToolEffect] {
        if mime != nil {
            return ImageAsync(input, length, mime, token)
        }
        if pdf {
            return PossiblePdfAsync(input, length, path, selection, force, hard, token)
        }
        return TextAsync(input, Array.Empty[uint8](), length, path, selection, force, hard, token)
    }

    private async func ImageAsync(input Stream, length int64, mime string, token CancellationToken) Task[TurnToolEffect] {
        if length > ViewPdf.MaxBytes { return TooLarge(length, ViewPdf.MaxBytes, false) }
        let reading = ReadBytesAsync(input, Array.Empty[uint8](), ViewPdf.MaxBytes, token)
        let data = await reading.ConfigureAwait(false)
        if data == nil { return TooLarge(ViewPdf.MaxBytes + 1L, ViewPdf.MaxBytes, false) }
        return Binary(InterfaceStrings.Format("S08-035"), "image", mime, data)
    }

    private async func PossiblePdfAsync(input Stream, length int64, path string, selection ViewRange?, force bool,
                                       hard int32, token CancellationToken) Task[TurnToolEffect] {
        let header = GC.AllocateUninitializedArray[uint8](1024)
        let reading = input.ReadAtLeastAsync(header.AsMemory(), header.Length, false, token)
        let count = await reading.ConfigureAwait(false)
        let prefix = header.AsSpan(0, count).ToArray()
        if !Encoding.ASCII.GetString(prefix).Contains("%PDF-", StringComparison.Ordinal) {
            let text = TextAsync(input, prefix, length, path, selection, force, hard, token)
            return await text.ConfigureAwait(false)
        }
        SetKind("pdf")
        if length > ViewPdf.MaxBytes { return ViewPdf.Oversize(path, length) }
        let document = ReadBytesAsync(input, prefix, ViewPdf.MaxBytes, token)
        let data = await document.ConfigureAwait(false)
        if data == nil { return ViewPdf.Oversize(path, ViewPdf.MaxBytes + 1L) }
        return ViewPdf.Read(data, path, selection, nativePdf, Budget(force), (text string) ->
            if force { ContextFailure(text) } else { nil }, token)
    }

    private async func TextAsync(input Stream, prefix []uint8, length int64, path string, selection ViewRange?,
                                  force bool, hard int32, token CancellationToken) Task[TurnToolEffect] {
        if length > hard { return TooLarge(length, hard, selection != nil) }
        if Guidance(length, selection, force) is TurnToolEffect guidance { return guidance }
        let requested = selection ?? ViewRange(1, int32.MaxValue)
        let budget = if !policy.Enabled && !force { HardFileLimit } else { Budget(force) }
        let reading = ViewText.ReadAsync(input, prefix, requested, budget, hard, token)
        let content = await reading.ConfigureAwait(false)
        if content.ExceededSize is int64 exceeded { return TooLarge(exceeded, hard, selection != nil) }
        if content.MissingLineCount is int32 count { return Beyond(requested.Start, count) }
        if force && ContextFailure(content.Text) is TurnToolEffect refusal { return refusal }
        let text = if !policy.Enabled && !force { Middle(content.Text) } else { content.Text }
        let result = if content.Notice != nil && policy.Enabled { text + "\n\n" + content.Notice } else { text }
        return Success(result, Log(path, text))
    }

    private async func OpenAsync(files IWorkspaceFiles, path string, token CancellationToken) Task[Stream] {
        if let noFollow = files as IWorkspaceNoFollowReads {
            return await noFollow.OpenRegularReadNoFollowAsync(path, token).ConfigureAwait(false) ??
                throw IOException("The view target changed before it could be read.")
        }
        return await files.OpenReadAsync(path, token).ConfigureAwait(false)
    }

    private func Guidance(bytes int64, selection ViewRange?, force bool) TurnToolEffect? ->
        if policy.Enabled && selection == nil && !force && bytes > policy.ThresholdBytes {
            Success(InterfaceStrings.Format("S08-037", []StringSlot{
                StringSlot("size", LargeOutputMessage.FormatSize(bytes)), StringSlot("grep tool", policy.GrepToolName)
            }))
        } else { nil }

    private func ContextFailure(text string) TurnToolEffect? {
        let tokens = estimateTokens(text)
        return if tokens <= remainingTokens { nil } else {
            Failure(InterfaceStrings.Format("S08-040", []StringSlot{
                Number("t", tokens), Number("b", Math.Max(0L, remainingTokens)), StringSlot("grep tool", policy.GrepToolName)
            }))
        }
    }

    private func Budget(force bool) int32 ->
        if force { HardFileLimit } else { int32(Math.Min(MaxRangedFileBytes, policy.ThresholdBytes)) }

    private func Middle(text string) string {
        let count = estimateTokens(text)
        let limit = Math.Max(1L, remainingTokens)
        if count <= limit || text.Length <= 1 { return text }
        let units = int32(Math.Max(0L, int64(text.Length) * limit / count / 2L))
        var tail = text.Length - units
        if tail < text.Length && char.IsLowSurrogate(text[tail]) { tail++ }
        return SessionLogDisplay.Head(text, units) + "\n\n" +
            Galaxy.Runtime.Core.Prompts.ModelVisibleTags.ViewTruncation("Middle of file omitted.") + "\n\n" + text.Substring(tail)
    }

    shared {
        internal func Success(text string, log string? = nil) TurnToolEffect -> Result(text, true, log, nil, nil, nil, nil)
        internal func Failure(text string) TurnToolEffect -> Result(text, false, nil, nil, nil, nil, nil)
        private func Denied() TurnToolEffect -> TurnToolEffect(InterfaceStrings.Format("S09-003"), TurnToolResult.Denied)

        internal func Binary(text string, kind string, mime string, bytes []uint8, description string? = nil) TurnToolEffect ->
            Result(text, true, nil, kind, mime, bytes, description)

        private func Result(text string, success bool, log string?, kind string?, mime string?, bytes ([]uint8)?,
                            description string?) TurnToolEffect {
            let buffer = ArrayBufferWriter[uint8]()
            {
                using let writer = Utf8JsonWriter(buffer)
                writer.WriteStartObject()
                writer.WriteString("textResultForLlm", text)
                writer.WriteString("resultType", if success { "success" } else { "failure" })
                // This tool already applies its own output policy, including its continuation marker.
                writer.WriteBoolean("skipLargeOutputProcessing", true)
                if log != nil { writer.WriteString("sessionLog", log) }
                if bytes != nil {
                    writer.WriteStartArray("binaryResultsForLlm")
                    writer.WriteStartObject()
                    writer.WriteString("type", kind)
                    writer.WriteString("mimeType", mime)
                    writer.WriteBase64String("data", bytes)
                    if description != nil { writer.WriteString("description", description) }
                    writer.WriteEndObject()
                    writer.WriteEndArray()
                }
                writer.WriteEndObject()
            }
            return TurnToolEffect(text, if success { TurnToolResult.Success } else { TurnToolResult.Failure },
                Answer: JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting}), SessionLog: log)
        }

        internal func Log(path string, text string) string? -> UnifiedDiff.Create(path, nil, text).Patch

        internal func Number(name string, value int64) StringSlot ->
            StringSlot(name, value.ToString(CultureInfo.InvariantCulture))

        internal func Beyond(start int32, count int32) TurnToolEffect ->
            Failure(InterfaceStrings.Format("S08-039", []StringSlot{
                Number("n", start), Number("m", count), StringSlot("s", if count == 1 { "" } else { "s" })
            }))

        private func Missing(path string) TurnToolEffect ->
            Failure(InterfaceStrings.Format("S08-032", []StringSlot{StringSlot("path", path)}))

        private func TooLarge(size int64, maximum int32, ranged bool) TurnToolEffect ->
            Failure(InterfaceStrings.Format("S08-036", []StringSlot{
                StringSlot("x.y", Megabytes(size)), Number("m", maximum / MiB)
            }) + InterfaceStrings.Format("S08-036", if ranged { 2 } else { 1 }))

        private func Megabytes(bytes int64) string ->
            Math.Round(float64(bytes) / MiB, 1, MidpointRounding.AwayFromZero).ToString("F1", CultureInfo.InvariantCulture)

        private func JsonQuote(path string) string {
            let buffer = ArrayBufferWriter[uint8]()
            {
                using let writer = Utf8JsonWriter(buffer)
                writer.WriteStringValue(path)
            }
            return Encoding.UTF8.GetString(buffer.WrittenSpan)
        }

        private func ParseRange(raw JsonElement) (ViewRange?, string?) {
            if raw.ValueKind != JsonValueKind.Array || raw.GetArrayLength() != 2 ||
               raw[0].ValueKind != JsonValueKind.Number || !raw[0].TryGetInt32(out let start) ||
               raw[1].ValueKind != JsonValueKind.Number || !raw[1].TryGetInt32(out let end) {
                return (nil, "Invalid view_range: expected two integers [start, end].")
            }
            if start < 1 { return (nil, InterfaceStrings.Format("S08-039", 1, []StringSlot{Number("n", start)})) }
            if end < 1 && end != -1 { return (nil, InterfaceStrings.Format("S08-039", 2, []StringSlot{Number("n", end)})) }
            if end != -1 && end < start {
                return (nil, InterfaceStrings.Format("S08-039", 3, []StringSlot{Number("e", end), Number("s", start)}))
            }
            return (ViewRange(start, if end == -1 { int32.MaxValue } else { end }), nil)
        }

        private func ImageMime(extension string) string? -> switch extension {
            case ".png": "image/png"
            case ".jpg" or ".jpeg": "image/jpeg"
            case ".gif": "image/gif"
            case ".webp": "image/webp"
            case ".bmp": "image/bmp"
            case ".tif" or ".tiff": "image/tiff"
            case ".ico": "image/x-icon"
            case ".heic": "image/heic"
            case ".avif": "image/avif"
            default: nil
        }

        private async func ReadBytesAsync(input Stream, prefix []uint8, maximum int32,
                                          token CancellationToken) Task[([]uint8)?] {
            let buffer = GC.AllocateUninitializedArray[uint8](64 * 1024)
            using let output = MemoryStream()
            output.Write(prefix)
            for {
                let reading = input.ReadAsync(buffer.AsMemory(), token)
                let count = await reading.ConfigureAwait(false)
                if count == 0 { return output.ToArray() }
                if output.Length + count > maximum { return nil }
                output.Write(buffer, 0, count)
            }
        }

        private func ErrorName(error IOException) string -> switch error.HResult & 0xFFFF {
            case 5 or 13: "EACCES"
            case 20 or 267: "ENOTDIR"
            case 36 or 206: "ENAMETOOLONG"
            case 40 or 62: "ELOOP"
            default: "EIO"
        }

        private func SetKind(kind string) { let _ = Activity.Current?.SetTag("galaxy.view.type", kind) }

        private func IsNetwork(path string) bool ->
            if OperatingSystem.IsWindows() { WindowsWorkspacePath.IsNetworkOrDevice(path) }
            else { path.StartsWith("\\\\", StringComparison.Ordinal) || path.StartsWith("//", StringComparison.Ordinal) }
    }
}
