package Galaxy.Base.Redaction

import System
import System.Collections.Generic
import System.IO
import System.Text

// One writer per stream. Flush is an end-of-input boundary; the caller
// retains ownership of the destination.
public class StreamingRedactor : IDisposable {
    private let filter RedactionFilter
    private let writer TextWriter
    private let registeredOnly bool
    private let normalizeShellLines bool
    private let segment Action[int64, string, int32, int32, bool]?
    private let pending StringBuilder = StringBuilder()
    private let pass RedactionPass = RedactionPass()
    private let hits List[RegisteredMatch] = List[RegisteredMatch]()
    private let scan RegisteredScan = RegisteredScan()
    private var accepted int64 = 0
    private var drained int64 = 0
    private var preceding char = char(0)
    private var complete bool = false
    internal prop LiteralSteps int64 -> scan.LiteralSteps
    internal prop ClientSteps int64 -> scan.Steps
    internal prop ClientOutputVisits int64 -> scan.OutputVisits
    internal prop ClientWindowCapacity int32 -> scan.Capacity
    internal prop ClientCursorCount int32 -> scan.CursorCount
    internal prop ContinuationCount int32 -> pass.ContinuationCount
    internal prop Drained int64 -> drained

    internal init(filter RedactionFilter, writer TextWriter, registeredOnly bool = false,
                  segment Action[int64, string, int32, int32, bool]? = nil, normalizeShellLines bool = false) {
        this.filter = filter
        this.writer = writer
        this.registeredOnly = registeredOnly
        this.normalizeShellLines = normalizeShellLines
        this.segment = segment
    }

    public func Write(chunk string) {
        ObjectDisposedException.ThrowIf(complete, this)
        ArgumentNullException.ThrowIfNull(chunk)
        if chunk.Length == 0 {
            return
        }
        let snapshot = filter.Snapshot(normalizeShellLines)
        scan.Prepare(snapshot, accepted, pending)
        var offset = 0
        while offset < chunk.Length {
            let count = Math.Min(4096 - pending.Length % 4096, chunk.Length - offset)
            let _ = pending.Append(chunk, offset, count)
            Scan(chunk, offset, count, snapshot.Client)
            offset += count
            if pending.Length % 4096 == 0 {
                let tail = Math.Max(192, scan.Tail(accepted))
                if pending.Length - tail >= 4096 {
                    Drain(pending.Length - tail)
                }
            }
            scan.SaveAnchors(snapshot.Client)
        }
        if registeredOnly {
            let available = pending.Length - scan.Tail(accepted)
            if available > 0 { Drain(available) }
        }
    }

    private func Scan(chunk string, offset int32, count int32, matcher ClientMatcher) {
        for i in offset ... offset + count {
            accepted++
            hits.AddRange(scan.Step(matcher, chunk[i], accepted))
        }
    }

    internal func DrainShellLine() {
        let available = pending.Length - scan.Tail(accepted)
        if available > 0 { Drain(available) }
    }

    private func Drain(count int32, finalInput bool = false) {
        let boundary = if count > 0 && count < pending.Length &&
            char.IsHighSurrogate(pending[count - 1]) && char.IsLowSurrogate(pending[count]) { count - 1 } else { count }
        let safe = pass.Run(nil, pending.ToString(), boundary, nil, hits, drained, preceding, scanTokens: !registeredOnly,
            segment: if segment == nil { nil } else { OnSegment }, finalInput: finalInput)
        if pass.Cut > 0 {
            preceding = pending[pass.Cut - 1]
        }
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

    private func OnSegment(text string, start int32, count int32, mask bool) ->
        segment!!(drained + int64(start), text, start, count, mask)

    public func Complete() {
        if !complete {
            complete = true
            if pending.Length != 0 {
                if scan.HasPending {
                    let snapshot = filter.Snapshot(normalizeShellLines)
                    scan.Prepare(snapshot, accepted, pending)
                    hits.AddRange(scan.Finish(snapshot.Client))
                }
                Drain(pending.Length, finalInput: true)
            }
            scan.Clear()
            writer.Flush()
        }
    }

    public func Flush() { Complete() }
    public func Dispose() { Complete() }

    internal func DiscardPending() {
        complete = true
        let _ = pending.Clear()
        hits.Clear()
        scan.Clear()
    }
}
