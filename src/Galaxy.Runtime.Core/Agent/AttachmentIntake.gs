package Galaxy.Runtime.Core

import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Prompts
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class AttachmentIntake {
    private const FileLimit int64 = 10 * 1024 * 1024
    private const LargeFileMarker string = " (large file: "

    internal func PathLine(path string) string -> "* " + PromptXml.AttachmentField(path)

    internal func DeniedFileLine(path string) string -> DeniedLine(PathLine(path))

    internal func HasLargeFileLine(line string, prefix string) bool ->
        line.StartsWith(prefix + LargeFileMarker, StringComparison.Ordinal)

    internal async func FreezeAsync(attachments JsonElement, filesForPath Func[string, IWorkspaceFiles],
                                   token CancellationToken) Task[Dictionary[int32, string]] {
        let lines = Dictionary[int32, string]()
        for i in 0 ... attachments.GetArrayLength() {
            let item = attachments[i]
            let kind = ProjectionField.Text(item, "type")
            if kind is not ("file" or "directory") { continue }
            token.ThrowIfCancellationRequested()
            let path = ProjectionField.Text(item, "path")!!
            let line = await DescribeAsync(filesForPath(path), path, kind, ProjectionField.Member(item, "lineRange"),
                token).ConfigureAwait(false)
            lines.Add(i, line)
        }
        return lines
    }

    private async func DescribeAsync(files IWorkspaceFiles, path string, kind string, lineRange JsonElement,
                                    token CancellationToken) Task[string] {
        let prefix = PathLine(path)
        try {
            let stat = await files.StatAsync(path, token).ConfigureAwait(false)
            if stat == nil { return ErrorLine(prefix, "path not found") }
            if stat.Kind == WorkspaceEntryKind.Directory {
                if kind != "directory" { return ErrorLine(prefix, "path is a directory") }
                let children = await files.ListAsync(path, token).ConfigureAwait(false)
                return "$prefix (${children.Count.ToString(CultureInfo.InvariantCulture)} items)"
            }
            if stat.Kind != WorkspaceEntryKind.File {
                let description = switch stat.Kind {
                    case WorkspaceEntryKind.Link: "symbolic link"
                    case WorkspaceEntryKind.Pipe: "pipe"
                    case WorkspaceEntryKind.Socket: "socket"
                    case WorkspaceEntryKind.Device: "device"
                    default: "non-regular file"
                }
                return ErrorLine(prefix, description)
            }
            if kind == "directory" { return ErrorLine(prefix, "path is not a directory") }
            let length = stat.Length ?? 0L
            if length > FileLimit {
                let label = (decimal(length) / (1024 * 1024)).ToString("0.##", CultureInfo.InvariantCulture)
                return "$prefix$LargeFileMarker${label}MB)"
            }
            if let total = stat.LineCount {
                if total < 0 { return prefix }
                let firstLine = ProjectionField.Member(lineRange, "start")
                let lastLine = ProjectionField.Member(lineRange, "end")
                if firstLine.ValueKind == JsonValueKind.Number && firstLine.TryGetInt64(out let start) &&
                   lastLine.ValueKind == JsonValueKind.Number && lastLine.TryGetInt64(out let end) {
                    let count = total.ToString(CultureInfo.InvariantCulture)
                    let first = start.ToString(CultureInfo.InvariantCulture)
                    if start == end { return "$prefix (line $first of $count lines)" }
                    return "$prefix (lines $first-${end.ToString(CultureInfo.InvariantCulture)} of $count lines)"
                }
            }
            return prefix
        } catch (UnauthorizedAccessException) { return DeniedLine(prefix) }
          catch (IOException) { return ErrorLine(prefix, "unable to inspect path") }
          catch (ArgumentException) { return ErrorLine(prefix, "invalid path") }
          catch (NotSupportedException) { return ErrorLine(prefix, "unsupported path") }
    }

    private func DeniedLine(prefix string) string -> ErrorLine(prefix, "access denied")

    private func ErrorLine(prefix string, diagnostic string) string ->
        "$prefix (error: ${PromptXml.AttachmentField(diagnostic)})"
}
