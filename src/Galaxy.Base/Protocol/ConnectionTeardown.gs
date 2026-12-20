package Galaxy.Base.Protocol

import Galaxy.Base.Concurrency
import System
import System.Diagnostics
import System.Threading
import System.Threading.Tasks

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Architecture.Tests")

internal data class TeardownDiagnostic(Phase string, Warning bool = false, Failure Exception? = nil)

internal class ConnectionTeardown {
    internal prop Begin Action[bool]?
    internal prop WriterFailed Action?
    internal prop Cleanup Func[CancellationToken, Task]?
    internal prop CreateCleanupOwner Func[OwnedTaskScope]?
    internal prop OwnCleanup Action[Task]?
    internal prop RejectCallbacks Action?
    internal prop Complete Action?
    internal prop Quiesced Action?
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

    internal func EmitLateWriterPhase(phase string, warning bool = false) {
        if Report != nil {
            Emit(phase, warning)
            return
        }
        try {
            if warning { Trace.TraceWarning("Connection teardown: $phase") }
            else { Trace.TraceInformation("Connection teardown: $phase") }
        } catch (Exception) {}
    }
}
