package Galaxy.Base.Redaction

import System
import System.Collections.Generic
import System.IO
import System.Text

internal class LiteralCursor {
    internal let Index PrefixIndex
    internal var State int32 = 0
    internal var RetiredAt int64 = int64.MaxValue

    internal init(index PrefixIndex) {
        Index = index
    }
}

internal data struct StreamMatch(Start int64, End int64)

internal class ClientCursor {
    internal let Start int32
    internal let Count int32
    internal var State int32 = 0
    internal var Depth int32 = 0
    internal var Suffixes ClientSuffixCache? = nil

    internal init(shard ClientShard) {
        Start = shard.Start
        Count = shard.Count
    }
}

// One writer per stream. Flush is an end-of-input boundary; the caller
// retains ownership of the destination.
public class StreamingRedactor : IDisposable {
    private let filter RedactionFilter
    private let writer TextWriter
    private let pending StringBuilder = StringBuilder()
    private let pass RedactionPass = RedactionPass()
    private let cursors List[LiteralCursor] = List[LiteralCursor]()
    private let hits List[StreamMatch] = List[StreamMatch]()
    private var clientCursors List[ClientCursor] = List[ClientCursor]()
    private let clientActivation List[int64] = List[int64]()
    private var rotating LiteralCursor? = nil
    private var accepted int64 = 0
    private var drained int64 = 0
    private var complete bool = false
    private var literalSteps int64 = 0
    private var suffixVisits int64 = 0
    internal prop LiteralSteps int64 -> literalSteps
    internal prop SuffixVisits int64 -> suffixVisits
    internal prop ClientCursorCount int32 -> clientCursors.Count
    internal prop ContinuationCount int32 -> pass.ContinuationCount

    internal init(filter RedactionFilter, writer TextWriter) {
        this.filter = filter
        this.writer = writer
    }

    public func Write(chunk string) {
        ObjectDisposedException.ThrowIf(complete, this)
        ArgumentNullException.ThrowIfNull(chunk)
        if chunk.Length == 0 {
            return
        }
        let snapshot = filter.Snapshot()
        ActivateClients(snapshot.Client)
        rotating = Activate(rotating, snapshot.Rotating)
        var offset = 0
        while offset < chunk.Length {
            let count = Math.Min(4096 - pending.Length % 4096, chunk.Length - offset)
            let _ = pending.Append(chunk, offset, count)
            Scan(chunk, offset, count, snapshot.Client)
            offset += count
            if pending.Length % 4096 == 0 {
                var tail = 192
                for cursor in cursors {
                    tail = Math.Max(tail, cursor.Index.Depth(cursor.State))
                }
                for cursor in clientCursors {
                    tail = Math.Max(tail, cursor.Depth)
                }
                if pending.Length - tail >= 4096 {
                    Drain(pending.Length - tail)
                }
            }
        }
    }

    private func ActivateClients(matcher ClientMatcher) {
        if clientActivation.Count == matcher.Count {
            return
        }
        while clientActivation.Count < matcher.Count {
            clientActivation.Add(accepted)
        }
        let next = List[ClientCursor]()
        for shard in matcher.Shards {
            var sharedCursor ClientCursor? = nil
            var depth = 0
            for old in clientCursors {
                if old.Start == shard.Start && old.Count == shard.Count {
                    sharedCursor = old
                    break
                }
                if old.Start >= shard.Start && old.Start < shard.Start + shard.Count {
                    depth = Math.Max(depth, old.Depth)
                }
            }
            if let same = sharedCursor {
                next.Add(same)
            } else {
                let cursor = ClientCursor(shard)
                if depth != 0 {
                    cursor.Suffixes = ClientSuffixCache(accepted)
                    // The longest live prefix contains every shorter live
                    // suffix in the merged shards. Migrate just that prefix.
                    for c in pending.ToString(pending.Length - depth, depth) {
                        cursor.State = shard.Index.Step(cursor.State, c)
                        literalSteps++
                    }
                }
                next.Add(cursor)
            }
        }
        clientCursors = next
    }

    private func Activate(current LiteralCursor?, index PrefixIndex) LiteralCursor? {
        if let active = current {
            if active.Index == index {
                return active
            }
            if active.State == 0 {
                let _ = cursors.Remove(active)
            } else {
                active.RetiredAt = accepted
            }
        }
        if index.Longest == 0 {
            return nil
        }
        let cursor = LiteralCursor(index)
        cursors.Add(cursor)
        return cursor
    }

    private func Scan(chunk string, offset int32, count int32, matcher ClientMatcher) {
        if cursors.Count == 0 && clientCursors.Count == 0 {
            accepted += count
            return
        }
        for i in offset ... offset + count {
            accepted++
            var longest = 0
            for k in 0 ... clientCursors.Count {
                let cursor = clientCursors[k]
                let index = matcher.Shards[k].Index
                cursor.State = index.Step(cursor.State, chunk[i])
                literalSteps++
                var length = 0
                if let cache = cursor.Suffixes {
                    if accepted - cache.StartedAt < index.Longest {
                        let before = cache.Visits
                        length = index.ClientHit(cursor.State, accepted, clientActivation, cache)
                        suffixVisits += cache.Visits - before
                    } else {
                        // Every possible match now starts after activation.
                        cursor.Suffixes = nil
                        length = index.Hit(cursor.State)
                    }
                } else {
                    length = index.Hit(cursor.State)
                }
                longest = Math.Max(longest, length)
            }
            var j = cursors.Count - 1
            while j >= 0 {
                let cursor = cursors[j]
                let index = cursor.Index
                literalSteps++
                cursor.State = index.Step(cursor.State, chunk[i])
                // Once the longest suffix starts outside the interval,
                // no shorter suffix can still belong to this generation.
                if accepted - index.Depth(cursor.State) >= cursor.RetiredAt {
                    cursors.RemoveAt(j)
                } else {
                    let length = index.Hit(cursor.State)
                    if accepted - length < cursor.RetiredAt {
                        longest = Math.Max(longest, length)
                    }
                }
                j--
            }
            if longest > 0 {
                hits.Add(StreamMatch(accepted - longest, accepted))
            }
        }
        for k in 0 ... clientCursors.Count {
            let cursor = clientCursors[k]
            cursor.Depth = matcher.Shards[k].Index.Depth(cursor.State)
        }
    }

    private func Drain(count int32) {
        let safe = pass.Run(nil, pending.ToString(), count, nil, hits, drained)
        let _ = pending.Remove(0, pass.Cut)
        drained += pass.Cut
        var keep = 0
        for i in 0 ... hits.Count {
            let hit = hits[i]
            if hit.Start >= drained {
                hits[keep] = hit
                keep++
            }
        }
        hits.RemoveRange(keep, hits.Count - keep)
        writer.Write(safe)
    }

    public func Complete() {
        if !complete {
            complete = true
            if pending.Length != 0 {
                Drain(pending.Length)
            }
            clientCursors.Clear()
            clientActivation.Clear()
            rotating = nil
            cursors.Clear()
            writer.Flush()
        }
    }

    public func Flush() { Complete() }
    public func Dispose() { Complete() }
}
