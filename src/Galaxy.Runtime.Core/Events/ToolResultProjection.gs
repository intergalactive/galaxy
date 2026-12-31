package Galaxy.Runtime.Core.Events

import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Prompts
import Galaxy.Runtime.Core.Providers
import Galaxy.Shared
import System
import System.Buffers.Text
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Text.Json

internal class ToolResultProjection {
    shared {
        private const DefaultInlineBytes int32 = 10 * 1024 * 1024

        internal func Render(data JsonElement, inlineLimit int32 = DefaultInlineBytes) MessageContent {
            let success = ProjectionField.Flag(data, "success") == true
            let result = ProjectionField.Member(data, "result")
            if let references = RenderReferences(ProjectionField.Member(result, "toolReferences")) { return references }
            let error = ProjectionField.Member(data, "error")
            let text = ModelConversation.ToolResultText(success, ProjectionField.Text(result, "content"),
                ProjectionField.Text(error, "message"))
            let binaries = ProjectionField.Member(result, "binaryResultsForLlm")
            if !success || binaries.ValueKind != JsonValueKind.Array || binaries.GetArrayLength() == 0 {
                return TextContent(text)
            }

            let parts = ImmutableList.CreateBuilder[ContentPart]()
            let lines = List[string]()
            if text != "" { lines.Add(text) }
            for entry in binaries.EnumerateArray() {
                let mime = ProjectionField.Text(entry, "mimeType")?.ToLowerInvariant() ?? ""
                if mime == ViewPdf.MimeType {
                    if ProjectionField.Text(entry, "omittedReason") == nil &&
                       ProjectionField.Text(entry, "data") is string fileData &&
                       Base64.IsValid(fileData, out let size) && size > 0 && size <= ViewPdf.MaxNativeBytes {
                        let filename = ProjectionField.Text(entry, "description") ?? "document.pdf"
                        parts.Add(FilePart(filename, "data:$mime;base64,$fileData"))
                    } else { lines.Add(DocumentOmission()) }
                    continue
                }
                if !mime.StartsWith("image/", StringComparison.Ordinal) { continue }
                let reason = ProjectionField.Text(entry, "omittedReason")
                let description = ProjectionField.Text(entry, "description")
                let screenshot = ProjectionField.Flag(entry, "galaxyScreenshot") == true
                if mime is not ("image/png" or "image/jpeg" or "image/webp" or "image/gif") ||
                    reason == "unsupported_format" {
                    lines.Add(if !string.IsNullOrEmpty(reason) {
                        InterfaceStrings.Format(StringKeys.S18_014,
                            []StringSlot{StringSlot("mime type", mime), StringSlot("omitted reason", reason)})
                    } else { InterfaceStrings.Format(StringKeys.S18_010, []StringSlot{StringSlot("mime type", mime)}) })
                    continue
                }
                let bytes = ProjectionField.Text(entry, "data")
                if bytes == nil && reason == nil && ProjectionField.Text(entry, "url") is string url {
                    parts.Add(ImagePart(url, nil, Description: description, Screenshot: screenshot))
                    continue
                }
                var length = 0
                let valid = bytes != nil && Base64.IsValid(bytes, out length)
                let declared = ProjectionField.Member(entry, "byteLength")
                let size = if valid { int64(length) }
                    else if declared.ValueKind == JsonValueKind.Number && declared.TryGetInt64(out let recorded) { recorded }
                    else { 0L }
                if reason == "too_large" || size > inlineLimit {
                    lines.Add(ModelVisibleTags.Omitted(mime, "${Size(size)} exceeds the ${Size(inlineLimit)} inline limit"))
                } else if reason == "asset_unavailable" || !valid {
                    lines.Add(ModelVisibleTags.Omitted(mime, "${Size(size)} binary asset unavailable"))
                } else {
                    parts.Add(ImagePart("data:$mime;base64,$bytes", nil, Description: description, Screenshot: screenshot))
                }
            }
            if lines.Count != 0 { parts.Insert(0, TextPart(string.Join("\n", lines))) }
            return PartsContent(parts.ToImmutable())
        }

        // The journal keeps valid PDFs; project them for the current route when building a request.
        internal func ForRoute(message CanonicalMessage, documentTypes IReadOnlySet[string]) CanonicalMessage {
            if message.Role != MessageRole.Tool || documentTypes.Contains(ViewPdf.MimeType) ||
               message.Content is not PartsContent parts { return message }
            let content = ImmutableList.CreateBuilder[ContentPart]()
            var omitted = false
            for entry in parts.Value {
                if entry is FilePart file &&
                   file.FileData.StartsWith("data:" + ViewPdf.MimeType + ";", StringComparison.OrdinalIgnoreCase) {
                    omitted = true
                    content.Add(TextPart(DocumentOmission()))
                } else { content.Add(entry) }
            }
            return if omitted { message with { Content = PartsContent(content.ToImmutable()) } } else { message }
        }

        private func DocumentOmission() string ->
            ModelVisibleTags.Omitted(ViewPdf.MimeType, "the model cannot read documents in tool results")

        private func RenderReferences(value JsonElement) PartsContent? {
            if value.ValueKind != JsonValueKind.Array || value.GetArrayLength() == 0 { return nil }
            let parts = ImmutableList.CreateBuilder[ContentPart]()
            for entry in value.EnumerateArray() {
                if let name = ProjectionField.DecodeString(entry) {
                    if ToolNames.Validate(name) == ToolNameValidation.Valid { parts.Add(ToolReferencePart(name)) }
                }
            }
            return if parts.Count == 0 { nil } else { PartsContent(parts.ToImmutable()) }
        }

        internal func RenderUserShell(data JsonElement, command string?) TextContent {
            let success = ProjectionField.Flag(data, "success") == true
            let status = if success { "exit code 0" } else { "non-zero exit code" }
            let introduction = InterfaceStrings.Format(StringKeys.S18_017, []StringSlot{StringSlot("exit status", status)})
            let commandLine = if string.IsNullOrEmpty(command) { "${ModelVisibleTags.CommandLabel} ${ModelVisibleTags.UnknownCommand}" }
                else { "${ModelVisibleTags.CommandLabel}\n$command" }
            let error = ProjectionField.Text(ProjectionField.Member(data, "error"), "message")
            let output = if success { ProjectionField.Text(ProjectionField.Member(data, "result"), "content") ?? "" }
                else if !string.IsNullOrEmpty(error) { error } else { InterfaceStrings.Format(StringKeys.S18_018) }
            return TextContent(ModelVisibleTags.Block(ModelVisibleTags.UserShellCommandOutput,
                "$introduction\n\n$commandLine\n\n${ModelVisibleTags.OutputLabel}\n$output"))
        }

        private func Size(bytes int64) string {
            let units = []string{"bytes", "KB", "MB", "GB", "TB", "PB", "EB"}
            var value = double(bytes)
            var unit = 0
            while value >= 1024 && unit < units.Length - 1 {
                value /= 1024
                unit++
            }
            return value.ToString("F2", CultureInfo.InvariantCulture) + " " + units[unit]
        }
    }
}
