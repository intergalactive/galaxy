package Galaxy.Base.Redaction

import System
import System.IO
import System.Text

// One writer per stream. Flush is an end-of-input boundary; the caller
// retains ownership of the destination.
public class StreamingRedactor : IDisposable {
    private let filter RedactionFilter
    private let writer TextWriter
    private let pending StringBuilder = StringBuilder()
    private let pass RedactionPass = RedactionPass()
    private var complete bool = false

    internal init(filter RedactionFilter, writer TextWriter) {
        this.filter = filter
        this.writer = writer
    }

    public func Write(chunk string) {
        ObjectDisposedException.ThrowIf(complete, this)
        ArgumentNullException.ThrowIfNull(chunk)
        var offset = 0
        while offset < chunk.Length {
            let count = Math.Min(4096 - pending.Length % 4096, chunk.Length - offset)
            let _ = pending.Append(chunk, offset, count)
            offset += count
            if pending.Length % 4096 == 0 {
                let index = filter.Snapshot()
                if pending.Length - index.Tail >= Math.Max(4096, index.Tail) {
                    Drain(index, pending.Length - index.Tail)
                }
            }
        }
    }

    private func Drain(index PrefixIndex, count int32) {
        let safe = pass.Run(index, pending.ToString(), count, nil)
        let _ = pending.Remove(0, count)
        writer.Write(safe)
    }

    public func Complete() {
        if !complete {
            complete = true
            if pending.Length != 0 {
                Drain(filter.Snapshot(), pending.Length)
            }
            writer.Flush()
        }
    }

    public func Flush() { Complete() }
    public func Dispose() { Complete() }
}
