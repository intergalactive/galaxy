package Galaxy.Runtime

import System
import System.Collections.Generic
import System.Text

internal sealed class EditBlockSearch(source List[EditSourceLine], ceiling int32) {
    private let canonical Dictionary[int32, []string] = Dictionary[int32, []string](5)

    internal func Find(before []string, after []string, endsAtLine bool, afterEndsAtLine bool,
                       first int32, last int32, eof bool = false, firstOnly bool = false) (List[EditBlock], int32?) {
        let matches = List[EditBlock]()
        if before.Length == 0 { return (matches, nil) }
        for level in 0 ... Math.Clamp(ceiling, 0, 10) + 1 {
            let dropFirst = (level is 7 or 9 or 10) && after.Length > 0 && before[0] == after[0]
            let dropLast = (level is 8 or 9 or 10) && after.Length > 0 &&
                before[before.Length - 1] == after[after.Length - 1]
            let front = dropFirst ? 1 : 0
            let back = dropLast ? 1 : 0
            if front + back >= before.Length || front + back > after.Length { continue }
            let old = before.AsSpan(front, before.Length - front - back).ToArray()
            let replacement = after.AsSpan(front, Math.Max(0, after.Length - front - back)).ToArray()
            let significant = List[int32]()
            let expected = [old.Length]string
            for i in 0 ... old.Length {
                if level >= 4 && String.IsNullOrWhiteSpace(old[i]) { continue }
                significant.Add(i)
                expected[i] = Normalize(old[i], level)
            }
            if significant.Count == 0 { continue }
            let lines = AtLevel(level)
            let mapped = [significant.Count]int32
            var matchedAfter ([]string)? = nil
            var eofEnd = source.Count
            if eof && level >= 4 {
                while eofEnd > first && String.IsNullOrWhiteSpace(source[eofEnd - 1].Text) { eofEnd-- }
            }
            for start in first ... last - significant.Count + 1 {
                if level >= 4 && String.IsNullOrWhiteSpace(source[start].Text) { continue }
                var cursor = start
                var count = 0
                for i in significant {
                    if level >= 4 {
                        while cursor < last && String.IsNullOrWhiteSpace(source[cursor].Text) { cursor++ }
                    }
                    if cursor >= last || !LineMatches(lines[cursor], expected[i], level,
                        count == 0, count == significant.Count - 1 && (!endsAtLine || dropLast)) { break }
                    mapped[count] = cursor
                    count++
                    cursor++
                }
                if count != significant.Count || (eof && cursor != eofEnd) { continue }
                if level > 0 && level < 10 && !ConsistentIndent(old, significant, mapped) { continue }
                let matchedBefore = [significant.Count]string
                for i in 0 ... significant.Count { matchedBefore[i] = old[significant[i]] }
                // Ignored pattern blanks are context when repeated, but explicit new blanks remain insertions.
                let newLines = matchedAfter ??
                    (if level >= 4 { RemoveRepeatedBlanks(old, replacement) } else { replacement })
                matchedAfter = newLines
                matches.Add(EditBlock(start, cursor, mapped.AsSpan().ToArray(), matchedBefore, newLines,
                    afterEndsAtLine && !dropLast))
                if firstOnly { break }
            }
            if matches.Count > 0 { return (matches, level) }
        }
        return (matches, nil)
    }

    private func RemoveRepeatedBlanks(before []string, after []string) []string {
        if !Array.Exists(before, line -> String.IsNullOrWhiteSpace(line)) ||
            !Array.Exists(after, line -> String.IsNullOrWhiteSpace(line)) {
            return after
        }
        let diff = EditMatcher.LineDiff(before, after)
        if diff == nil { return after }
        let result = List[string]()
        var index = 0
        for change in diff {
            while index < change.NewStart {
                if !String.IsNullOrWhiteSpace(after[index]) { result.Add(after[index]) }
                index++
            }
            while index < change.NewStart + change.NewCount {
                result.Add(after[index])
                index++
            }
        }
        while index < after.Length {
            if !String.IsNullOrWhiteSpace(after[index]) { result.Add(after[index]) }
            index++
        }
        return result.ToArray()
    }

    private func AtLevel(level int32) []string {
        let key = if level == 4 { 3 } else { Math.Min(level, 5) }
        if canonical.TryGetValue(key, out let cached) { return cached }
        let values = [source.Count]string
        for i in 0 ... source.Count { values[i] = Normalize(source[i].Text, key) }
        canonical.Add(key, values)
        return values
    }

    private func ConsistentIndent(old []string, indices List[int32], mapped []int32) bool {
        var patternPrefix = -1
        var filePrefix = -1
        var firstPattern string? = nil
        var firstFile string? = nil
        for i in 0 ... indices.Count {
            let pattern = old[indices[i]]
            let file = source[mapped[i]].Text
            if String.IsNullOrWhiteSpace(pattern) || String.IsNullOrWhiteSpace(file) { continue }
            let patternEnd = IndentLength(pattern)
            let fileEnd = IndentLength(file)
            if firstPattern == nil || firstFile == nil {
                firstPattern = pattern
                firstFile = file
                patternPrefix = patternEnd
                filePrefix = fileEnd
            } else {
                patternPrefix = CommonPrefix(firstPattern, pattern, Math.Min(patternPrefix, patternEnd))
                filePrefix = CommonPrefix(firstFile, file, Math.Min(filePrefix, fileEnd))
            }
        }
        if patternPrefix < 0 { return true }
        for i in 0 ... indices.Count {
            let pattern = old[indices[i]]
            let file = source[mapped[i]].Text
            if String.IsNullOrWhiteSpace(pattern) || String.IsNullOrWhiteSpace(file) { continue }
            if !pattern.AsSpan(patternPrefix, IndentLength(pattern) - patternPrefix).SequenceEqual(
                file.AsSpan(filePrefix, IndentLength(file) - filePrefix)) { return false }
        }
        return true
    }

    private func CommonPrefix(a string, b string, limit int32) int32 {
        var i = 0
        while i < limit && a[i] == b[i] { i++ }
        return i
    }

    private func IndentLength(value string) int32 {
        var i = 0
        while i < value.Length && Char.IsWhiteSpace(value[i]) { i++ }
        return i
    }

    private func LineMatches(file string, pattern string, level int32, first bool, last bool) bool {
        if file == pattern { return true }
        if level < 6 { return false }
        let start = if first && pattern.StartsWith("...", StringComparison.Ordinal) { 3 } else { 0 }
        let end = if last && pattern.Length - start >= 3 &&
            pattern.EndsWith("...", StringComparison.Ordinal) { pattern.Length - 3 } else { pattern.Length }
        let inner = pattern.Substring(start, end - start)
        if inner.Length == 0 { return false }
        if first && last { return file.Contains(inner, StringComparison.Ordinal) }
        if first { return file.EndsWith(inner, StringComparison.Ordinal) }
        return last && file.StartsWith(inner, StringComparison.Ordinal)
    }

    private func Normalize(value string, level int32) string {
        if level == 0 { return value }
        let start = IndentLength(value)
        if level == 1 { return value.Substring(start) }
        let result = StringBuilder(value.Length - start)
        var whitespace = false
        for i in start ... value.Length {
            let c = value[i]
            if Char.IsWhiteSpace(c) {
                if level == 2 && !whitespace { let _ = result.Append(' ') }
                whitespace = true
                continue
            }
            if level >= 5 && c == ';' { continue }
            whitespace = false
            let _ = switch c {
                case '‘' or '’' or '‚' or '‛' or '′': result.Append('\'')
                case '“' or '”' or '„' or '‟' or '″': result.Append('"')
                case '‐' or '‑' or '‒' or '–' or '—' or '―' or '−': result.Append('-')
                case '…': result.Append("...")
                case '×': result.Append('*')
                case '÷': result.Append('/')
                case '≤': result.Append("<=")
                case '≥': result.Append(">=")
                case '≠': result.Append("!=")
                case '©': result.Append("(c)")
                case '®': result.Append("(r)")
                case '™': result.Append("tm")
                default: result.Append(c)
            }
        }
        return result.ToString().ToUpperInvariant()
    }
}
