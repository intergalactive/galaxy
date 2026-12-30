package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import System
import System.Collections.Generic
import System.Linq
import System.Threading
import System.Threading.Tasks

// Times out sessions whose last routed request or dispatched callback is older than --session-idle-timeout.
internal sealed class SessionIdleSweep : IDisposable {
    shared {
        internal let MaxPeriod TimeSpan = TimeSpan.FromMinutes(5.0)

        internal func PeriodFor(timeout TimeSpan) TimeSpan -> if timeout < MaxPeriod { timeout } else { MaxPeriod }
    }

    private let engine EngineScope
    private let gate object = Object()
    private let stopping CancellationTokenSource = CancellationTokenSource()
    private let inFlight HashSet[SessionScope] = HashSet[SessionScope](ReferenceEqualityComparer.Instance)
    private var timer ITimer? = nil
    private var disposed bool
    internal let Timeout TimeSpan
    internal let Period TimeSpan
    private var lastSweep Task = Task.CompletedTask
    // Completes when every close attempt started by the latest tick has finished.
    internal prop LastSweep Task -> Volatile.Read(in lastSweep)

    internal init(engine EngineScope, timeout TimeSpan) {
        if timeout <= TimeSpan.Zero { throw ArgumentOutOfRangeException(nameof(timeout)) }
        this.engine = engine
        Timeout = timeout
        Period = PeriodFor(timeout)
    }

    internal func Start() {
        lock gate {
            if disposed || timer != nil { return }
            timer = CreateTimerWithoutInheritedContext()
        }
    }

    // Ticks must not inherit, or keep alive, the async-local values of whatever code started the engine.
    private func CreateTimerWithoutInheritedContext() ITimer {
        if ExecutionContext.IsFlowSuppressed() { return engine.Clock.CreateTimer(_ -> Sweep(), nil, Period, Period) }
        using let _ = ExecutionContext.SuppressFlow()
        return engine.Clock.CreateTimer(_ -> Sweep(), nil, Period, Period)
    }

    // Each tick observes the generation it sweeps; a later replacement under the same id is never closed.
    internal func Sweep() {
        var due List[(SessionScope, RegistryKey)]
        // An exception must not escape the timer callback; the next tick tries again.
        try {
            due = DueSessions()
        } catch (error Exception) {
            engine.Process.Logging.Write(RuntimeLogLevel.Warn, "Galaxy.Runtime.Core.SessionIdleSweep",
                "Idle sweep failed: ${error.Message}", engine: engine)
            return
        }
        // TryTimeOut never throws; it reports each failed attempt through its task.
        let attempts = Task.WhenAll(due.Select(candidate -> TryTimeOut(candidate.Item1, candidate.Item2)))
        Volatile.Write(ref lastSweep, attempts)
    }

    private func DueSessions() List[(SessionScope, RegistryKey)] {
        let due = List[(SessionScope, RegistryKey)]()
        for session in engine.Routes.SnapshotScopes() {
            guard let route = session.Route else { continue }
            if engine.Clock.GetElapsedTime(session.LastActivity) < Timeout { continue }
            due.Add((session, route.Key))
        }
        return due
    }

    internal func TryTimeOut(session SessionScope, observed RegistryKey) Task[bool] {
        lock gate {
            if disposed || !inFlight.Add(session) { return Task.FromResult(false) }
        }
        var attempt Task[bool]
        try {
            attempt = session.TimeOutIfIdleAsync(observed, Timeout, stopping.Token)
        } catch (error Exception) {
            attempt = Task.FromException[bool](error)
        }
        return FinishAsync(session, attempt)
    }

    private async func FinishAsync(session SessionScope, attempt Task[bool]) Task[bool] {
        var closed = false
        var failure Exception? = nil
        try {
            closed = await attempt.ConfigureAwait(false)
        } catch (error Exception) {
            failure = error
        }
        lock gate { let _ = inFlight.Remove(session) }
        // Engine shutdown cancels attempts; that is not a failure.
        if failure != nil && !(failure is OperationCanceledException && stopping.IsCancellationRequested) {
            engine.Process.Logging.Write(RuntimeLogLevel.Warn, "Galaxy.Runtime.Core.SessionIdleSweep",
                "Idle timeout could not close session ${session.PublicId}: ${failure.Message}", engine: engine)
        }
        return closed
    }

    public func Dispose() {
        var stopped ITimer?
        lock gate {
            if disposed { return }
            disposed = true
            stopped = timer
            timer = nil
        }
        stopped?.Dispose()
        stopping.Cancel()
    }
}
