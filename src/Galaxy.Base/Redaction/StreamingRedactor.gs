package Galaxy.Base.Redaction

import System
import System.Collections.Generic
import System.IO
import System.Text

internal class AcceptedWindow {
    internal let Index PrefixIndex
    internal var End int32

    internal init(index PrefixIndex, end int32) {
        Index = index
        End = end
    }
}

// One writer per stream. Flush is an end-of-input boundary; the caller
// retains ownership of the destination.
public class StreamingRedactor : IDisposable {
    private let filter RedactionFilter
    private let writer TextWriter
    private let pending StringBuilder = StringBuilder()
    private let pass RedactionPass = RedactionPass()
    private let previous List[AcceptedWindow] = List[AcceptedWindow]()
    private var current PrefixIndex? = nil
    private var tail int32 = 0
    private var complete bool = false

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
        let index = filter.Snapshot()
        if let active = current {
            if active != index && pending.Length > 0 {
                previous.Add(AcceptedWindow(active, pending.Length))
            }
        }
        current = index
        tail = Math.Max(tail, index.Tail)
        var offset = 0
        while offset < chunk.Length {
            let count = Math.Min(4096 - pending.Length % 4096, chunk.Length - offset)
            let _ = pending.Append(chunk, offset, count)
            offset += count
            if pending.Length % 4096 == 0 && pending.Length - tail >= Math.Max(4096, tail) {
                Drain(index, pending.Length - tail)
            }
        }
    }

    private func Drain(index PrefixIndex, count int32) {
        let safe = pass.Run(index, pending.ToString(), count, nil, previous)
        let _ = pending.Remove(0, count)
        tail = index.Tail
        var remove = 0
        for window in previous {
            window.End -= count
            if window.End <= 0 {
                remove++
            } else {
                tail = Math.Max(tail, window.Index.Tail)
            }
        }
        previous.RemoveRange(0, remove)
        writer.Write(safe)
    }

    public func Complete() {
        if !complete {
            complete = true
            if pending.Length != 0 {
                Drain(current!!, pending.Length)
                current = nil
            }
            writer.Flush()
        }
    }

    public func Flush() { Complete() }
    public func Dispose() { Complete() }
}
