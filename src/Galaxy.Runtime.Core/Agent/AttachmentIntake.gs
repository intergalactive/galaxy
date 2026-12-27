package Galaxy.Runtime.Core

import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class AttachmentIntake {
    private const FileLimit int64 = 10 * 1024 * 1024

    internal async func FreezeAsync(attachments JsonElement, filesForPath Func[string, IWorkspaceFiles],
                                   token CancellationToken) Task[Dictionary[int32, string]] {
        let lines = Dictionary[int32, string]()
        for i in 0 ... attachments.GetArrayLength() {
            let item = attachments[i]
            let kind = ProjectionField.Text(item, "type")
            if kind is not ("file" or "directory") { continue }
            token.ThrowIfCancellationRequested()
            let path = ProjectionField.Text(item, "path")!!
            let line = await DescribeAsync(filesForPath(path), path, kind, item, token).ConfigureAwait(false)
            lines.Add(i, line)
        }
        return lines
    }

    private async func DescribeAsync(files IWorkspaceFiles, path string, kind string, item JsonElement,
                                    token CancellationToken) Task[string] {
        let prefix = "* " + path
        try {
            let stat = await files.StatAsync(path, token).ConfigureAwait(false)
            if stat == nil { return "$prefix (error: path not found)" }
            if stat.Kind == WorkspaceEntryKind.Directory {
                if kind != "directory" { return "$prefix (error: path is a directory)" }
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
                return "$prefix (error: $description)"
            }
            if kind == "directory" { return "$prefix (error: path is not a directory)" }
            let length = stat.Length ?? 0L
            if length > FileLimit {
                let label = (decimal(length) / (1024 * 1024)).ToString("0.##", CultureInfo.InvariantCulture)
                return "$prefix (large file: ${label}MB)"
            }
            // Line counts are not stat metadata. Report the requested range without reading contents.
            let bounds = ProjectionField.Member(item, "lineRange")
            if bounds.ValueKind == JsonValueKind.Object {
                let start = bounds.GetProperty("start").GetInt64()
                let end = bounds.GetProperty("end").GetInt64()
                let first = start.ToString(CultureInfo.InvariantCulture)
                let last = end.ToString(CultureInfo.InvariantCulture)
                return if start == end { "$prefix (line $first)" } else { "$prefix (lines $first-$last)" }
            }
            return prefix
        } catch (UnauthorizedAccessException) { return "$prefix (error: access denied)" }
          catch (IOException) { return "$prefix (error: unable to inspect path)" }
          catch (ArgumentException) { return "$prefix (error: invalid path)" }
          catch (NotSupportedException) { return "$prefix (error: unsupported path)" }
    }
}
