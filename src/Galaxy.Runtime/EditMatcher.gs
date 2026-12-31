package Galaxy.Runtime

import Galaxy.Base.Text
import System
import System.Collections.Generic
import System.Text

internal data struct EditLineRange(First int32, Last int32)
internal data class EditClosestRegion(Range EditLineRange, Lines IReadOnlyList[string])
internal enum EditMatchKind { NoMatch, Ambiguous, Exact, Fuzzy }
internal data class EditMatch(Kind EditMatchKind, Level int32?, Changes IReadOnlyList[FileTextChange],
    Ranges IReadOnlyList[EditLineRange], Closest EditClosestRegion? = nil, ChangeSpanStarts IReadOnlyList[int32]? = nil)

internal data struct EditSourceLine(Text string, Start int32, End int32)
internal data class EditBlock(Start int32, End int32, Lines []int32, Before []string, After []string,
    AfterEndsAtLine bool)

internal shared class EditMatcher {
    internal func Match(text string, oldText string, replacement string, maxFuzzyLevel int32 = 10, missFeedback bool = false,
                        exactRange EditLineRange? = nil) EditMatch {
        let bom = BomLength(text)
        if text.Length == bom && oldText.Length == 0 {
            return EditMatch(EditMatchKind.Exact, nil,
                if replacement.Length == 0 { Array.Empty[FileTextChange]() }
                else { []FileTextChange{FileTextChange(bom, 0, replacement)} }, Array.Empty[EditLineRange]())
        }
        let source = FileLines(text)
        let ranges = List[EditLineRange]()
        if oldText.Length != 0 {
            var start = text.IndexOf(oldText, bom, StringComparison.Ordinal)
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
                return EditMatch(EditMatchKind.Exact, nil,
                    OccurrenceChanges(source, chosen, oldText, replacement, text.Length), ranges)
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

    // The exact pass only: every occurrence from left to right, never overlapping (replace_all).
    internal func MatchAll(text string, oldText string, replacement string, missFeedback bool = false) EditMatch {
        let source = FileLines(text)
        let ranges = List[EditLineRange]()
        let changes = List[FileTextChange]()
        let changeSpanStarts = List[int32]()
        var start = if oldText.Length == 0 { -1 } else { text.IndexOf(oldText, BomLength(text), StringComparison.Ordinal) }
        while start >= 0 {
            let next = text.IndexOf(oldText, start + oldText.Length, StringComparison.Ordinal)
            ranges.Add(MatchRange(source, start, start + oldText.Length))
            for change in OccurrenceChanges(source, start, oldText, replacement, if next < 0 { text.Length } else { next }) {
                changes.Add(change)
                changeSpanStarts.Add(start)
            }
            start = next
        }
        if ranges.Count != 0 { return EditMatch(EditMatchKind.Exact, nil, changes, ranges, ChangeSpanStarts: changeSpanStarts) }
        return EditMatch(EditMatchKind.NoMatch, nil, Array.Empty[FileTextChange](), ranges,
            if missFeedback { EditMissRegion.Find(source, Pattern(oldText, out let _)) } else { nil })
    }

    // A whole-line deletion also removes the line break, up to limit.
    private func OccurrenceChanges(source List[EditSourceLine], start int32, oldText string, replacement string,
                                   limit int32) IReadOnlyList[FileTextChange] {
        var end = start + oldText.Length
        if replacement.Length == 0 && start == source[LineAt(source, start)].Start {
            let line = source[LineAt(source, end - 1)]
            if end >= line.Start + line.Text.Length { end = Math.Max(end, Math.Min(line.End, limit)) }
        }
        return ExactChanges(start, end, oldText, replacement)
    }

    // The 1-based line holding offset.
    internal func LineNumber(source List[EditSourceLine], offset int32) int32 -> LineAt(source, offset) + 1

    internal func FileLines(text string) List[EditSourceLine] -> Lines(text, BomLength(text))

    private func BomLength(text string) int32 -> text.StartsWith('\ufeff') ? 1 : 0

    private func Lines(text string, first int32 = 0) List[EditSourceLine] {
        let lines = List[EditSourceLine]()
        var start = first
        var i = first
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

    private func ExactChanges(start int32, end int32, old string, replacement string) IReadOnlyList[FileTextChange] {
        if old == replacement { return Array.Empty[FileTextChange]() }
        if replacement.Length == 0 { return []FileTextChange{FileTextChange(start, end - start, "")} }

        let oldLines = Lines(old)
        let newLines = Lines(replacement)
        let diff = LineDiff(LineBodies(oldLines), LineBodies(newLines)) ??
            AlignedLineChanges(oldLines.Count, newLines.Count, (a, b) -> oldLines[a].Text == newLines[b].Text)
        let changes = List[FileTextChange]()
        var oldIndex = 0
        var newIndex = 0
        for i in 0 ... diff.Count + 1 {
            let change = if i < diff.Count { diff[i] } else { DiffChange(oldLines.Count, 0, newLines.Count, 0) }
            while oldIndex < change.OldStart {
                let previous = oldLines[oldIndex]
                let next = newLines[newIndex]
                let endingStart = previous.Start + previous.Text.Length
                let endingLength = previous.End - endingStart
                let needsEnding = next.End > next.Start + next.Text.Length
                if (endingLength != 0) != needsEnding {
                    // Copy the matched body from the preimage even if it gains or loses its terminator.
                    changes.Add(FileTextChange(start + endingStart, endingLength, needsEnding ? "\n" : ""))
                }
                oldIndex++
                newIndex++
            }
            if i == diff.Count { break }
            oldIndex += change.OldCount
            newIndex += change.NewCount
            var a = if change.OldStart < oldLines.Count { oldLines[change.OldStart].Start } else { old.Length }
            var b = if change.NewStart < newLines.Count { newLines[change.NewStart].Start } else { replacement.Length }
            var aEnd = if change.OldCount == 0 { a } else { oldLines[change.OldStart + change.OldCount - 1].End }
            var bEnd = if change.NewCount == 0 { b } else { newLines[change.NewStart + change.NewCount - 1].End }
            // Keep equal partial-line context, comparing line endings as units.
            let aStart = a
            while a < aEnd && b < bEnd {
                if IsBreak(old[a]) && IsBreak(replacement[b]) {
                    a += BreakWidth(old, a, aEnd)
                    b += BreakWidth(replacement, b, bEnd)
                } else if old[a] == replacement[b] {
                    a++
                    b++
                } else { break }
            }
            if a > aStart && (InsideScalar(old, a) || InsideScalar(replacement, b)) {
                a--
                b--
            }
            while aEnd > a && bEnd > b {
                if IsBreak(old[aEnd - 1]) && IsBreak(replacement[bEnd - 1]) {
                    aEnd -= BreakWidth(old, aEnd - 1, a, true)
                    bEnd -= BreakWidth(replacement, bEnd - 1, b, true)
                } else if old[aEnd - 1] == replacement[bEnd - 1] {
                    aEnd--
                    bEnd--
                } else { break }
            }
            if InsideScalar(old, aEnd) || InsideScalar(replacement, bEnd) {
                aEnd++
                bEnd++
            }
            if a != aEnd || b != bEnd {
                var inserted = replacement.Substring(b, bEnd - b)
                let followsPreservedCr = a > 0 && old[a - 1] == '\r' && (a == old.Length || old[a] != '\n') &&
                    (changes.Count == 0 || changes[changes.Count - 1].Start + changes[changes.Count - 1].Length < start + a)
                let nextIsBreak = if inserted.Length != 0 { IsBreak(inserted[0]) }
                    else { aEnd < old.Length && old[aEnd] == '\n' }
                if followsPreservedCr && nextIsBreak {
                    // Normalize both sides of this join so two line breaks cannot become one CRLF.
                    a--
                    inserted = "\n" + inserted
                }
                changes.Add(FileTextChange(start + a, aEnd - a, inserted))
            }
        }
        return changes
    }

    private func IsBreak(c char) bool -> c is '\r' or '\n'

    private func BreakWidth(text string, index int32, limit int32, backwards bool = false) int32 {
        let pair = if backwards { index > limit && text[index - 1] == '\r' && text[index] == '\n' }
            else { index + 1 < limit && text[index] == '\r' && text[index + 1] == '\n' }
        return pair ? 2 : 1
    }

    private func InsideScalar(text string, index int32) bool ->
        index > 0 && index < text.Length && Char.IsSurrogatePair(text, index - 1)

    private func Pattern(text string, out endsAtLine bool) []string {
        endsAtLine = text.EndsWith('\n') || text.EndsWith('\r')
        return LineBodies(Lines(text))
    }

    private func LineBodies(lines List[EditSourceLine]) []string {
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
                             changes List[FileTextChange], patchTerminators HashSet[int32]? = nil) {
        let diff = if block.Before.Length == 0 || block.After.Length == 0 { nil }
            else { LineDiff(block.Before, block.After) }
        let spans = diff ?? AlignedLineChanges(block.Before.Length, block.After.Length,
            (a, b) -> block.Before[a] == block.After[b])
        for change in spans {
            AddMapped(text, source, block, change.OldStart, change.OldCount, change.NewStart,
                change.NewCount, changes, patchTerminators)
        }
        if patchTerminators == nil && block.AfterEndsAtLine && block.End == source.Count && text.Length != 0 &&
            (text[text.Length - 1] is not ('\r' or '\n')) &&
            (changes.Count == 0 || changes[changes.Count - 1].Start + changes[changes.Count - 1].Length < text.Length) {
            changes.Add(FileTextChange(text.Length, 0, "\n"))
        }
    }

    private func AlignedLineChanges(oldCount int32, newCount int32, equal Func[int32, int32, bool]) List[DiffChange] {
        let changes = List[DiffChange]()
        var oldEnd = oldCount
        var newEnd = newCount
        while oldEnd > 0 && newEnd > 0 && equal(oldEnd - 1, newEnd - 1) {
            oldEnd--
            newEnd--
        }
        var first = 0
        for i in 0 ... Math.Min(oldEnd, newEnd) {
            if !equal(i, i) { continue }
            if i != first { changes.Add(DiffChange(first, i - first, first, i - first)) }
            first = i + 1
        }
        if oldEnd != first || newEnd != first {
            changes.Add(DiffChange(first, oldEnd - first, first, newEnd - first))
        }
        return changes
    }

    private func AddMapped(text string, source List[EditSourceLine], block EditBlock, from int32, count int32,
                           newFrom int32, newCount int32, changes List[FileTextChange], patchTerminators HashSet[int32]?) {
        if count == 0 {
            let point = from < block.Lines.Length ? block.Lines[from] : block.End
            AddGap(text, source, block, point, point, newFrom, newFrom + newCount, changes, patchTerminators)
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
            AddGap(text, source, block, block.Lines[old], block.Lines[limit - 1] + 1, next, after, changes, patchTerminators)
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
                        newFirst int32, newLast int32, changes List[FileTextChange], patchTerminators HashSet[int32]?) {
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
                (patchTerminators == nil && block.AfterEndsAtLine) {
                let _ = result.Append('\n')
                let _ = patchTerminators?.Add(changes.Count)
            }
        }
        changes.Add(FileTextChange(start, end - start, result.ToString()))
    }

    private func NeedsEofSeparator(text string, changes List[FileTextChange]) bool {
        let bom = BomLength(text)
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
