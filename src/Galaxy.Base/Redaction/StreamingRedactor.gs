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

// One writer per stream. Flush is an end-of-input boundary; the caller
// retains ownership of the destination.
public class StreamingRedactor : IDisposable {
    private let filter RedactionFilter
    private let writer TextWriter
    private let pending StringBuilder = StringBuilder()
    private let pass RedactionPass = RedactionPass()
    private let cursors List[LiteralCursor] = List[LiteralCursor]()
    private let hits List[StreamMatch] = List[StreamMatch]()
    private let clientScan ClientScan = ClientScan()
    private let clientActivation List[int64] = List[int64]()
    private var rotating LiteralCursor? = nil
    private var accepted int64 = 0
    private var drained int64 = 0
    private var complete bool = false
    private var literalSteps int64 = 0
    internal prop LiteralSteps int64 -> literalSteps
    internal prop ClientProbes int64 -> clientScan.Probes
    internal prop ClientWindowCapacity int32 -> clientScan.Capacity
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
                tail = Math.Max(tail, snapshot.Client.Longest - 1)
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
        clientScan.Prepare(matcher, clientActivation)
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
        if cursors.Count == 0 && matcher.Count == 0 {
            accepted += count
            return
        }
        for i in offset ... offset + count {
            accepted++
            var longest = clientScan.Step(matcher, chunk[i], accepted, clientActivation)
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
            clientScan.Clear()
            clientActivation.Clear()
            rotating = nil
            cursors.Clear()
            writer.Flush()
        }
    }

    public func Flush() { Complete() }
    public func Dispose() { Complete() }
}
