package Galaxy.Base.Text

import System
import System.Collections.Generic

internal class DiffLines {
    shared {
        private const MaxLines int32 = 256 * 1024

        internal func Parse(text string) DiffLines? {
            let starts = List[int32]()
            var start = 0
            while start < text.Length {
                if starts.Count == MaxLines { return nil }
                starts.Add(start)
                let lf = text.IndexOf('\n', start)
                if lf < 0 { break }
                start = lf + 1
            }
            return DiffLines(text, starts)
        }
    }

    internal let Text string
    private let starts List[int32]

    private init(text string, starts List[int32]) {
        Text = text
        this.starts = starts
    }

    internal prop Count int32 -> starts.Count
    internal func Start(index int32) int32 -> index == Count ? Text.Length : starts[index]
    internal func Length(index int32) int32 -> Start(index + 1) - Start(index)
}

internal data struct DiffChange(OldStart int32, OldCount int32, NewStart int32, NewCount int32)

internal class BoundedMyersDiff {
    private var steps int32 = 1_000_000
    private var characters int32 = 32 * 1024 * 1024

    internal func Find(oldLines DiffLines, newLines DiffLines) List[DiffChange]? {
        var start = 0
        var oldEnd = oldLines.Count
        var newEnd = newLines.Count
        while start < oldEnd && start < newEnd && Matches(oldLines, start, newLines, start) {
            start++
        }
        while oldEnd > start && newEnd > start && Matches(oldLines, oldEnd - 1, newLines, newEnd - 1) {
            oldEnd--
            newEnd--
        }
        if Exhausted { return nil }

        let n = oldEnd - start
        let m = newEnd - start
        if n == 0 || m == 0 {
            let changes = List[DiffChange]()
            if n != 0 || m != 0 {
                changes.Add(DiffChange(start, n, start, m))
            }
            return changes
        }

        // Row d stores the furthest x on each reachable diagonal k = 2*i - d.
        // Reserve work before allocating the row, so the trace is also bounded.
        let trace = List[[]int32](){ []int32{0} }
        for d in 1 ... (n + m + 1) {
            steps -= d + 1
            if Exhausted { return nil }
            let previous = trace[d - 1]
            let row = [d + 1]int32
            for i in 0 ... (d + 1) {
                let down = GoesDown(previous, i, d)
                var x = down ? previous[i] : previous[i - 1] + 1
                var y = x - (2 * i - d)
                while x < n && y < m && Matches(oldLines, start + x, newLines, start + y) {
                    x++
                    y++
                }
                if Exhausted { return nil }
                if x == n && y == m {
                    return Reconstruct(trace, start, n, m)
                }
                row[i] = x
            }
            trace.Add(row)
        }
        throw InvalidOperationException("The diff search did not reach the end of both inputs.")
    }

    private prop Exhausted bool -> steps < 0 || characters < 0

    private func Matches(oldLines DiffLines, x int32, newLines DiffLines, y int32) bool {
        steps--
        let length = oldLines.Length(x)
        if length != newLines.Length(y) { return false }
        characters -= length
        return !Exhausted && String.CompareOrdinal(oldLines.Text, oldLines.Start(x), newLines.Text, newLines.Start(y), length) == 0
    }

    private func GoesDown(previous []int32, i int32, d int32) bool ->
        i == 0 || (i < d && previous[i - 1] < previous[i])

    private func Reconstruct(trace List[[]int32], offset int32, endX int32, endY int32) List[DiffChange] {
        let changes = List[DiffChange]()
        var x = endX
        var y = endY
        for var d = trace.Count; d > 0; d-- {
            let previous = trace[d - 1]
            let k = x - y
            let i = (k + d) / 2
            let down = GoesDown(previous, i, d)
            let prevX = down ? previous[i] : previous[i - 1]
            let prevY = prevX - (down ? k + 1 : k - 1)
            let removed = down ? 0 : 1
            let added = down ? 1 : 0
            let oldStart = offset + prevX
            let newStart = offset + prevY
            let last = changes.Count - 1
            if last >= 0 && changes[last].OldStart == oldStart + removed && changes[last].NewStart == newStart + added {
                let next = changes[last]
                changes[last] = DiffChange(oldStart, removed + next.OldCount, newStart, added + next.NewCount)
            } else {
                changes.Add(DiffChange(oldStart, removed, newStart, added))
            }
            x = prevX
            y = prevY
        }
        changes.Reverse()
        return changes
    }
}
