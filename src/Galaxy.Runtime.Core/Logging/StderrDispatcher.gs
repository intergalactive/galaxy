package Galaxy.Runtime.Core

import Galaxy.Base.IO
import System
import System.Collections.Generic
import System.IO
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks

internal class StderrLogSink(dispatcher StderrDispatcher, dropped Action) {
    // Guarded by the dispatcher. Only this sink's normal records count toward its drain.
    internal var Closed bool = false
    internal var Pending int32 = 0
    internal let Drained TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

    internal func TryOffer(line string) bool -> dispatcher.TryOffer(line, dropped, this)
    internal func StopAsync() Task -> dispatcher.Stop(this)
}

internal class StderrDispatcher(writer TextWriter) {
    // Ordinary records cannot use the last part of the shared character budget.
    internal const DiagnosticReserveChars int32 = 64 * 1024
    private let gate object = Object()
    private let writeGate object = Object()
    private let queue Queue[(string, Action, StderrLogSink?)] = Queue[(string, Action, StderrLogSink?)]()
    private var running bool = false
    private var queuedLogs int32 = 0
    private var queuedDiagnostics int32 = 0
    private var queuedChars int64 = 0

    internal func TryOffer(line string, dropped Action, owner StderrLogSink? = nil) bool {
        lock gate {
            let budget = 2L * ProcessLogFiles.SegmentBytes - (if owner == nil { 0L } else { int64(DiagnosticReserveChars) })
            if (if owner == nil { queuedDiagnostics >= 64 } else { owner.Closed || queuedLogs >= 64 }) ||
                queuedChars + line.Length > budget { return false }
            if !running {
                if !ThreadPool.UnsafeQueueUserWorkItem[StderrDispatcher](dispatcher -> dispatcher.Drain(), this, false) {
                    return false
                }
                running = true
            }
            queue.Enqueue((line, dropped, owner))
            queuedChars += line.Length
            if owner == nil {
                queuedDiagnostics++
            } else {
                queuedLogs++
                owner.Pending++
            }
            return true
        }
    }

    internal func Stop(owner StderrLogSink) Task {
        lock gate {
            owner.Closed = true
            if owner.Pending == 0 { let _ = owner.Drained.TrySetResult() }
            return owner.Drained.Task
        }
    }

    internal func WriteDiagnosticLine(text string, dropped Action) {
        if InCallback { return }
        var idle = false
        lock gate { idle = !running && Monitor.TryEnter(writeGate) }
        if !idle {
            // Queue once rather than wait on the caller's thread for a busy or blocked writer.
            if !TryOffer(text + Environment.NewLine, dropped) { dropped() }
            return
        }
        try {
            WriteHeld(text, diagnosticLine: true)
        } finally {
            Monitor.Exit(writeGate)
        }
    }

    private func Drain() {
        for {
            var entry (string, Action, StderrLogSink?)
            lock gate {
                if !queue.TryDequeue(out entry) {
                    running = false
                    return
                }
                queuedChars -= entry.Item1.Length
                if entry.Item3 == nil { queuedDiagnostics-- }
                else { queuedLogs-- }
            }
            let (line, dropped, owner) = entry
            try {
                Write(line)
            } catch (Exception) {
                dropped()
            } finally {
                if owner != nil {
                    lock gate {
                        owner.Pending--
                        if owner.Closed && owner.Pending == 0 { let _ = owner.Drained.TrySetResult() }
                    }
                }
            }
        }
    }

    private func Write(text string) {
        lock writeGate { WriteHeld(text, diagnosticLine: false) }
    }

    private func WriteHeld(text string, diagnosticLine bool) {
        inCallback.Value = true
        try {
            if diagnosticLine {
                writer.WriteLine(text)
            } else {
                writer.Write(text)
                writer.Flush()
            }
        } finally {
            inCallback.Value = false
        }
    }

    shared {
        private let dispatchers ConditionalWeakTable[TextWriter, StderrDispatcher] =
            ConditionalWeakTable[TextWriter, StderrDispatcher]()
        private let inCallback AsyncLocal[bool] = AsyncLocal[bool]()

        internal prop InCallback bool -> inCallback.Value
        internal func ForWriter(writer TextWriter) StderrDispatcher ->
            dispatchers.GetValue(writer, value -> StderrDispatcher(value))
    }
}
