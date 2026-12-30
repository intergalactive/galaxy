package Galaxy.Base.Protocol

import Galaxy.Base.Concurrency
import System
import System.Collections.Generic
import System.Diagnostics
import System.Threading
import System.Threading.Tasks

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Architecture.Tests")

internal data class TeardownDiagnostic(Phase string, Warning bool = false, Failure Exception? = nil)

internal class ConnectionTeardown {
    private let writerDiagnostics Queue[(TeardownDiagnostic, bool)] = Queue[(TeardownDiagnostic, bool)]()
    private var publishingWriterDiagnostics bool
    internal prop Begin Action[bool]?
    internal prop ClaimFatalClose Action?
    internal prop WriterFailed Action?
    internal prop Cleanup Func[CancellationToken, Task]?
    internal prop CreateCleanupOwner Func[OwnedTaskScope]?
    internal prop OwnCleanup Action[Task]?
    internal prop RejectCallbacks Action?
    internal prop Complete Action?
    internal prop Quiesced Action?
    internal prop FinalFrameLost Action?
    internal prop Report Action[TeardownDiagnostic]?
    internal prop Tracked bool
    internal prop StdioHalfClose bool
    internal prop EnterWriterContext Func[IDisposable]?
    internal prop ReportBestEffortFailure Action[Exception]?

    internal func Emit(phase string, warning bool = false, failure Exception? = nil) {
        try { Report?.Invoke(TeardownDiagnostic(phase, warning, failure)) }
        catch (Exception) {
            // A diagnostics subscriber cannot interrupt teardown.
        }
    }

    internal func QueueWriterPhase(phase string, warning bool = false, traceFallback bool = false) {
        if Report == nil && !traceFallback { return }
        lock writerDiagnostics {
            writerDiagnostics.Enqueue((TeardownDiagnostic(phase, warning), traceFallback))
            if publishingWriterDiagnostics { return }
            publishingWriterDiagnostics = true
        }
        let _ = ThreadPool.UnsafeQueueUserWorkItem((_ object?) -> PublishWriterPhases(), nil)
    }

    private func PublishWriterPhases() {
        for {
            var next (TeardownDiagnostic, bool)
            lock writerDiagnostics {
                if !writerDiagnostics.TryDequeue(out next) {
                    publishingWriterDiagnostics = false
                    return
                }
            }
            let (diagnostic, traceFallback) = next
            if Report != nil { Emit(diagnostic.Phase, diagnostic.Warning) }
            else if traceFallback { TraceWriterPhase(diagnostic) }
        }
    }

    private func TraceWriterPhase(diagnostic TeardownDiagnostic) {
        let phase = diagnostic.Phase
        try {
            if diagnostic.Warning { Trace.TraceWarning("Connection teardown: $phase") }
            else { Trace.TraceInformation("Connection teardown: $phase") }
        } catch (Exception) {}
    }
}
