package Galaxy.Base.IO

import DiffPlex
import DiffPlex.Model
import System
import System.Collections.Generic
import System.Globalization
import System.Text

public data struct UnifiedDiffResult(Patch string?, AddedLines int32, RemovedLines int32, SizeExceeded bool)

public shared class UnifiedDiff {
    public const MAX_DIFF_SIZE_BYTES int32 = 5 * 1024 * 1024
    private const ContextLines int32 = 3

    // A null side means the file does not exist; an empty string is an existing empty file.
    public func Create(path string, before string?, after string?) UnifiedDiffResult {
        let oldText = before ?? ""
        let newText = after ?? ""
        if IsOversized(oldText) || IsOversized(newText) {
            return UnifiedDiffResult(nil, 0, 0, true)
        }
        if before == after {
            return UnifiedDiffResult("", 0, 0, false)
        }

        let normalizedPath = path.Replace('\\', '/')
        let oldPath = QuotePath("a/" + normalizedPath)
        let newPath = QuotePath("b/" + normalizedPath)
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
            return UnifiedDiffResult(nil, 0, 0, true)
        }

        let diff = Differ.Instance.CreateCustomDiffs(oldText, newText, false, SplitLines)
        var added = 0
        var removed = 0
        var first = 0
        while first < diff.DiffBlocks.Count && !patch.Exceeded {
            var last = first
            while last + 1 < diff.DiffBlocks.Count {
                let current = diff.DiffBlocks[last]
                if diff.DiffBlocks[last + 1].DeleteStartA - current.DeleteStartA - current.DeleteCountA > 2 * ContextLines {
                    break
                }
                last++
            }
            WriteHunk(patch, diff, first, last)
            for i in first ... (last + 1) {
                added += diff.DiffBlocks[i].InsertCountB
                removed += diff.DiffBlocks[i].DeleteCountA
            }
            first = last + 1
        }
        return if patch.Exceeded { UnifiedDiffResult(nil, 0, 0, true) }
            else { UnifiedDiffResult(patch.Text.ToString(), added, removed, false) }
    }

    private func IsOversized(text string) bool ->
        text.Length > MAX_DIFF_SIZE_BYTES || Encoding.UTF8.GetByteCount(text) > MAX_DIFF_SIZE_BYTES

    private func SplitLines(text string) []string {
        let lines = List[string]()
        var start = 0
        while start < text.Length {
            let lf = text.IndexOf('\n', start)
            let end = if lf < 0 { text.Length } else { lf + 1 }
            lines.Add(text.Substring(start, end - start))
            start = end
        }
        return lines.ToArray()
    }

    private func QuotePath(path string) string {
        let escaped = path.Replace("\\", "\\\\").Replace("\"", "\\\"")
            .Replace("\t", "\\t").Replace("\n", "\\n").Replace("\r", "\\r")
        return if escaped == path { path } else { "\"" + escaped + "\"" }
    }

    private func WriteHunk(patch PatchBuffer, diff DiffResult, first int32, last int32) {
        let start = diff.DiffBlocks[first]
        let end = diff.DiffBlocks[last]
        let leading = Math.Min(ContextLines, start.DeleteStartA)
        var oldIndex = start.DeleteStartA - leading
        let newIndex = start.InsertStartB - leading
        let oldEnd = Math.Min(diff.PiecesOld.Count, end.DeleteStartA + end.DeleteCountA + ContextLines)
        let newEnd = Math.Min(diff.PiecesNew.Count, end.InsertStartB + end.InsertCountB + ContextLines)
        patch.Append("@@ -" + Range(oldIndex, oldEnd) + " +" + Range(newIndex, newEnd) + " @@\n")
        for i in first ... (last + 1) {
            if patch.Exceeded { return }
            let change = diff.DiffBlocks[i]
            WriteLines(patch, diff, " ", oldIndex, change.DeleteStartA)
            oldIndex = change.DeleteStartA + change.DeleteCountA
            WriteLines(patch, diff, "-", change.DeleteStartA, oldIndex)
            WriteLines(patch, diff, "+", change.InsertStartB, change.InsertStartB + change.InsertCountB)
        }
        WriteLines(patch, diff, " ", oldIndex, oldEnd)
    }

    private func Range(start int32, end int32) string {
        let count = end - start
        let first = if count == 0 { start } else { start + 1 }
        let number = first.ToString(CultureInfo.InvariantCulture)
        return if count == 1 { number } else { number + "," + count.ToString(CultureInfo.InvariantCulture) }
    }

    private func WriteLines(patch PatchBuffer, diff DiffResult, prefix string, start int32, end int32) {
        let lines = if prefix == "+" { diff.PiecesNew } else { diff.PiecesOld }
        for var i = start; i < end && !patch.Exceeded; i++ {
            let line = lines[i]!!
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
