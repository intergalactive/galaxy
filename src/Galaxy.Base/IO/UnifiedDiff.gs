package Galaxy.Base.IO

import Galaxy.Base.Text
import System
import System.Collections.Generic
import System.Globalization
import System.Text

public enum UnifiedDiffLimit {
    None,
    Size,
    Work
}

public data struct UnifiedDiffResult(Patch string?, AddedLines int32, RemovedLines int32, Limit UnifiedDiffLimit) {
    public prop SizeExceeded bool -> Limit == UnifiedDiffLimit.Size
}

public shared class UnifiedDiff {
    public const MAX_DIFF_SIZE_BYTES int32 = 5 * 1024 * 1024
    private const ContextLines int32 = 3

    // Callers normalize separators for their source filesystem; literal backslashes are preserved.
    // A null side means the file does not exist; an empty string is an existing empty file.
    public func Create(path string, before string?, after string?) UnifiedDiffResult {
        let oldText = before ?? ""
        let newText = after ?? ""
        if IsOversized(oldText) || IsOversized(newText) {
            return UnifiedDiffResult(nil, 0, 0, UnifiedDiffLimit.Size)
        }
        if before == after {
            return UnifiedDiffResult("", 0, 0, UnifiedDiffLimit.None)
        }

        let oldPath = QuotePath("a/" + path)
        let newPath = QuotePath("b/" + path)
        let patch = PatchBuffer()
        patch.Append("diff --git $oldPath $newPath\n")
        if before == nil {
            patch.Append("create file mode 100644\n--- a/dev/null\n+++ $newPath\n")
        } else if after == nil {
            patch.Append("deleted file mode 100644\nindex 0000000..0000000\n--- $oldPath\n+++ /dev/null\n")
        } else {
            patch.Append("index 0000000..0000000 100644\n--- $oldPath\n+++ $newPath\n")
        }
        if patch.Exceeded {
            return UnifiedDiffResult(nil, 0, 0, UnifiedDiffLimit.Size)
        }

        let oldLines = DiffLines.Parse(oldText)
        let newLines = DiffLines.Parse(newText)
        if oldLines == nil || newLines == nil {
            return UnifiedDiffResult(nil, 0, 0, UnifiedDiffLimit.Work)
        }
        let changes = BoundedMyersDiff().Find(oldLines, newLines)
        if changes == nil {
            return UnifiedDiffResult(nil, 0, 0, UnifiedDiffLimit.Work)
        }
        var added = 0
        var removed = 0
        var first = 0
        while first < changes.Count && !patch.Exceeded {
            var last = first
            while last + 1 < changes.Count {
                let current = changes[last]
                if changes[last + 1].OldStart - current.OldStart - current.OldCount > 2 * ContextLines {
                    break
                }
                last++
            }
            WriteHunk(patch, oldLines, newLines, changes, first, last)
            for i in first ... (last + 1) {
                added += changes[i].NewCount
                removed += changes[i].OldCount
            }
            first = last + 1
        }
        return if patch.Exceeded { UnifiedDiffResult(nil, 0, 0, UnifiedDiffLimit.Size) }
            else { UnifiedDiffResult(patch.Text.ToString(), added, removed, UnifiedDiffLimit.None) }
    }

    private func IsOversized(text string) bool ->
        text.Length > MAX_DIFF_SIZE_BYTES || Encoding.UTF8.GetByteCount(text) > MAX_DIFF_SIZE_BYTES

    private func QuotePath(path string) string {
        let escaped = path.Replace("\\", "\\\\").Replace("\"", "\\\"")
            .Replace("\t", "\\t").Replace("\n", "\\n").Replace("\r", "\\r")
        return if escaped == path { path } else { "\"" + escaped + "\"" }
    }

    private func WriteHunk(patch PatchBuffer, oldLines DiffLines, newLines DiffLines, changes List[DiffChange], first int32, last int32) {
        let start = changes[first]
        let end = changes[last]
        let leading = Math.Min(ContextLines, start.OldStart)
        var oldIndex = start.OldStart - leading
        let newIndex = start.NewStart - leading
        let oldEnd = Math.Min(oldLines.Count, end.OldStart + end.OldCount + ContextLines)
        let newEnd = Math.Min(newLines.Count, end.NewStart + end.NewCount + ContextLines)
        patch.Append("@@ -" + Range(oldIndex, oldEnd) + " +" + Range(newIndex, newEnd) + " @@\n")
        for i in first ... (last + 1) {
            if patch.Exceeded { return }
            let change = changes[i]
            WriteLines(patch, oldLines, " ", oldIndex, change.OldStart)
            oldIndex = change.OldStart + change.OldCount
            WriteLines(patch, oldLines, "-", change.OldStart, oldIndex)
            WriteLines(patch, newLines, "+", change.NewStart, change.NewStart + change.NewCount)
        }
        WriteLines(patch, oldLines, " ", oldIndex, oldEnd)
    }

    private func Range(start int32, end int32) string {
        let count = end - start
        let first = if count == 0 { start } else { start + 1 }
        let number = first.ToString(CultureInfo.InvariantCulture)
        return if count == 1 { number } else { number + "," + count.ToString(CultureInfo.InvariantCulture) }
    }

    private func WriteLines(patch PatchBuffer, lines DiffLines, prefix string, start int32, end int32) {
        for var i = start; i < end && !patch.Exceeded; i++ {
            let line = lines.Text.AsSpan(lines.Start(i), lines.Length(i))
            patch.Append(prefix)
            patch.Append(line)
            if line[line.Length - 1] != '\n' {
                patch.Append("\n\\ No newline at end of file\n")
            }
        }
    }
}

class PatchBuffer {
    internal let Text StringBuilder = StringBuilder()
    private var bytes int32
    internal prop Exceeded bool { get; private set; }

    internal func Append(value string) {
        Append(value.AsSpan())
    }

    internal func Append(value ReadOnlySpan[char]) {
        if Exceeded { return }
        let remaining = UnifiedDiff.MAX_DIFF_SIZE_BYTES - bytes
        if value.Length > remaining {
            Exceeded = true
            return
        }
        let size = Encoding.UTF8.GetByteCount(value)
        if size > remaining {
            Exceeded = true
            return
        }
        bytes += size
        let _ = Text.Append(value)
    }
}
