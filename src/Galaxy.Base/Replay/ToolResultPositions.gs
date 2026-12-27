package Galaxy.Base.Replay

import System
import System.Collections.Generic

internal shared class ToolResultPositions {
    // This order is only for provenance. Format-1 tool text keeps its legacy ordering.
    internal func InCallOrder(calls IReadOnlyList[string], results IReadOnlyList[string]) []int32 {
        let ranks = Dictionary[string, Queue[int32]](StringComparer.Ordinal)
        for i in 0 ... calls.Count {
            let id = calls[i]
            let queue = if ranks.TryGetValue(id, out let existing) { existing } else {
                let added = Queue[int32]()
                ranks.Add(id, added)
                added
            }
            queue.Enqueue(i)
        }
        let sorted = List[(int32, int32)](results.Count)
        for i in 0 ... results.Count {
            let rank = if ranks.TryGetValue(results[i], out let queue) && queue.TryDequeue(out let next) {
                next
            } else { int32.MaxValue }
            sorted.Add((rank, i))
        }
        sorted.Sort((a, b) -> {
            let difference = a.Item1.CompareTo(b.Item1)
            return if difference != 0 { difference } else { a.Item2.CompareTo(b.Item2) }
        })
        let positions = [results.Count]int32
        for i in 0 ... sorted.Count { positions[i] = sorted[i].Item2 }
        return positions
    }
}
