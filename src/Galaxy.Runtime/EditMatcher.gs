package Galaxy.Runtime

import Galaxy.Base.Text
import System
import System.Collections.Generic
import System.Text

internal data struct EditLineRange(First int32, Last int32)
internal data class EditClosestRegion(Range EditLineRange, Lines IReadOnlyList[string])
internal enum EditMatchKind { NoMatch, Ambiguous, Exact, Fuzzy }
internal data class EditMatch(Kind EditMatchKind, Level int32?, Changes IReadOnlyList[FileTextChange],
    Ranges IReadOnlyList[EditLineRange], Closest EditClosestRegion? = nil)

internal data struct EditSourceLine(Text string, Start int32, End int32)
internal data class EditBlock(Start int32, End int32, Lines []int32, Before []string, After []string,
    AfterEndsAtLine bool)

internal shared class EditMatcher {
    internal func Match(text string, oldText string, replacement string, maxFuzzyLevel int32 = 10, missFeedback bool = false,
                        exactRange EditLineRange? = nil) EditMatch {
        if text.Length == 0 && oldText.Length == 0 {
            return EditMatch(EditMatchKind.Exact, nil,
                if replacement.Length == 0 { Array.Empty[FileTextChange]() }
                else { []FileTextChange{FileTextChange(0, 0, replacement)} }, Array.Empty[EditLineRange]())
        }
        let source = Lines(text)
        let ranges = List[EditLineRange]()
        if oldText.Length != 0 {
            var start = text.IndexOf(oldText, StringComparison.Ordinal)
            var chosen = -1
            var selected = 0
            while start >= 0 {
                let location = MatchRange(source, start, start + oldText.Length)
                ranges.Add(location)
                if exactRange == nil || (location.First == exactRange.Value.First && location.Last == exactRange.Value.Last) {
                    chosen = start
                    selected++
                }
                start = text.IndexOf(oldText, start + 1, StringComparison.Ordinal)
            }
            if ranges.Count != 0 {
                if selected != 1 {
                    return EditMatch(EditMatchKind.Ambiguous, nil, Array.Empty[FileTextChange](), ranges)
                }
                var end = chosen + oldText.Length
                let lineStart = source[LineAt(source, chosen)].Start
                if replacement.Length == 0 &&
                    (chosen == lineStart || (lineStart == 0 && chosen == 1 && text[0] == '\ufeff')) {
                    let line = source[LineAt(source, end - 1)]
                    if end >= line.Start + line.Text.Length { end = line.End }
                }
                return EditMatch(EditMatchKind.Exact, nil,
                    if oldText == replacement { Array.Empty[FileTextChange]() }
                    else { []FileTextChange{FileTextChange(chosen, end - chosen, replacement)} }, ranges)
            }
        }
        let before = Pattern(oldText, out let endsAtLine)
        let after = Pattern(replacement, out let afterEndsAtLine)
        let search = EditBlockSearch(source, maxFuzzyLevel)
        let (blocks, level) = search.Find(before, after, endsAtLine, afterEndsAtLine, 0, source.Count)
        for block in blocks { ranges.Add(EditLineRange(block.Start + 1, block.End)) }
        if blocks.Count > 1 {
            return EditMatch(EditMatchKind.Ambiguous, level, Array.Empty[FileTextChange](), ranges)
        }
        if blocks.Count == 1 {
            let changes = List[FileTextChange]()
            AddChanges(text, source, blocks[0], changes)
            return EditMatch(EditMatchKind.Fuzzy, level, changes, ranges)
        }
        return EditMatch(EditMatchKind.NoMatch, nil, Array.Empty[FileTextChange](), ranges,
            if missFeedback { EditMissRegion.Find(source, before) } else { nil })
    }

    internal func Lines(text string) List[EditSourceLine] {
        let lines = List[EditSourceLine]()
        var start = 0
        var i = 0
        while i < text.Length {
            if text[i] is not ('\r' or '\n') {
                i++
                continue
            }
            let end = if text[i] == '\r' && i + 1 < text.Length && text[i + 1] == '\n' { i + 2 } else { i + 1 }
            lines.Add(EditSourceLine(text.Substring(start, i - start), start, end))
            start = end
            i = end
        }
        if start < text.Length { lines.Add(EditSourceLine(text.Substring(start), start, text.Length)) }
        return lines
    }

    private func Pattern(text string, out endsAtLine bool) []string {
        endsAtLine = text.EndsWith('\n') || text.EndsWith('\r')
        let lines = Lines(text)
        let values = [lines.Count]string
        for i in 0 ... lines.Count { values[i] = lines[i].Text }
        return values
    }

    private func MatchRange(source List[EditSourceLine], start int32, end int32) EditLineRange ->
        EditLineRange(LineAt(source, start) + 1, LineAt(source, end - 1) + 1)

    private func LineAt(source List[EditSourceLine], offset int32) int32 {
        var low = 0
        var high = source.Count - 1
        while low < high {
            let mid = low + (high - low) / 2
            if offset < source[mid].End { high = mid } else { low = mid + 1 }
        }
        return low
    }

    internal func AddChanges(text string, source List[EditSourceLine], block EditBlock,
                             changes List[FileTextChange], patch bool = false) {
        let diff = if block.Before.Length == 0 || block.After.Length == 0 { nil }
            else { LineDiff(block.Before, block.After) }
        if diff != nil {
            for change in diff {
                AddMapped(text, source, block, change.OldStart, change.OldCount, change.NewStart,
                    change.NewCount, changes, patch)
            }
        } else {
            // Retain equal aligned lines and a common suffix even if the bounded diff declines the input.
            var oldEnd = block.Before.Length
            var newEnd = block.After.Length
            while oldEnd > 0 && newEnd > 0 && block.Before[oldEnd - 1] == block.After[newEnd - 1] {
                oldEnd--
                newEnd--
            }
            var first = 0
            for i in 0 ... Math.Min(oldEnd, newEnd) {
                if block.Before[i] != block.After[i] { continue }
                AddMapped(text, source, block, first, i - first, first, i - first, changes, patch)
                first = i + 1
            }
            AddMapped(text, source, block, first, oldEnd - first, first, newEnd - first, changes, patch)
        }
        if !patch && block.AfterEndsAtLine && block.End == source.Count && text.Length != 0 &&
            (text[text.Length - 1] is not ('\r' or '\n')) &&
            (changes.Count == 0 || changes[changes.Count - 1].Start + changes[changes.Count - 1].Length < text.Length) {
            changes.Add(FileTextChange(text.Length, 0, "\n"))
        }
    }

    private func AddMapped(text string, source List[EditSourceLine], block EditBlock, from int32, count int32,
                           newFrom int32, newCount int32, changes List[FileTextChange], patch bool) {
        if count == 0 {
            let point = from < block.Lines.Length ? block.Lines[from] : block.End
            AddGap(text, source, block, point, point, newFrom, newFrom + newCount, changes, patch)
            return
        }
        var old = from
        var next = newFrom
        let end = from + count
        let newEnd = newFrom + newCount
        while old < end {
            var limit = old + 1
            while limit < end && block.Lines[limit] == block.Lines[limit - 1] + 1 { limit++ }
            let after = limit == end ? newEnd : Math.Min(newEnd, next + limit - old)
            AddGap(text, source, block, block.Lines[old], block.Lines[limit - 1] + 1, next, after, changes, patch)
            old = limit
            next = after
        }
    }

    internal func LineDiff(old []string, replacement []string) List[DiffChange]? {
        let before = DiffLines.Parse(String.Join("\n", old) + "\n")
        let after = DiffLines.Parse(String.Join("\n", replacement) + "\n")
        return if before != nil && after != nil { BoundedMyersDiff().Find(before, after) } else { nil }
    }

    private func AddGap(text string, source List[EditSourceLine], block EditBlock, first int32, last int32,
                        newFirst int32, newLast int32, changes List[FileTextChange], patch bool) {
        if first == last && newFirst == newLast { return }
        let start = if first < source.Count { source[first].Start } else { text.Length }
        let end = if last < source.Count { source[last].Start } else { text.Length }
        let result = StringBuilder()
        if newFirst != newLast {
            if start == text.Length && NeedsEofSeparator(text, changes) {
                let _ = result.Append('\n')
            }
            for i in newFirst ... newLast {
                if i != newFirst { let _ = result.Append('\n') }
                let _ = result.Append(block.After[i])
            }
            if end < text.Length || (end > 0 && (text[end - 1] is '\r' or '\n')) ||
                (!patch && block.AfterEndsAtLine) {
                let _ = result.Append('\n')
            }
        }
        changes.Add(FileTextChange(start, end - start, result.ToString()))
    }

    private func NeedsEofSeparator(text string, changes List[FileTextChange]) bool {
        let bom = if text.StartsWith('\ufeff') { 1 } else { 0 }
        var end = text.Length
        for var i = changes.Count - 1; i >= 0; i-- {
            let change = changes[i]
            if change.Start + change.Length != end { break }
            let replacement = change.Replacement
            if replacement.Length != 0 && !(bom != 0 && change.Start == 0 && replacement == "\ufeff") {
                return replacement[replacement.Length - 1] is not ('\r' or '\n')
            }
            end = change.Start
        }
        return end > bom && (text[end - 1] is not ('\r' or '\n'))
    }
}
