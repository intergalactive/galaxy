package Galaxy.Runtime.Core

import System
import System.Threading
import System.Threading.Tasks

internal enum TurnCancellationSource { None, Main, Interrupt }

internal sealed class SessionTurnCancellation : IDisposable {
    private let gate object = Object()
    private var setup TurnCancellationSignal = TurnCancellationSignal()
    private var lifecycle TurnCancellationSignal = TurnCancellationSignal()
    private var active RunCancellation? = nil
    private var runStarted TaskCompletionSource? = nil
    private var deferredSetupAbort CancellationToken?
    private var pendingAbortReason string?
    private var disposed bool

    internal prop HasActiveRun bool {
        get { lock gate { return active != nil } }
    }

    internal func BeginSetup() CancellationToken {
        lock gate {
            ObjectDisposedException.ThrowIf(disposed, this)
            if setup.Token.IsCancellationRequested {
                setup.Dispose()
                setup = TurnCancellationSignal()
            }
            return setup.Token
        }
    }

    internal func BeginLifecycleWork() CancellationToken {
        lock gate {
            ObjectDisposedException.ThrowIf(disposed, this)
            if lifecycle.Token.IsCancellationRequested {
                lifecycle.Dispose()
                lifecycle = TurnCancellationSignal()
            }
            return lifecycle.Token
        }
    }

    internal func BeginRun() RunCancellation {
        return TryBeginRun() ?? throw ObjectDisposedException(nameof(SessionTurnCancellation))
    }

    internal func TryBeginRun() RunCancellation? {
        lock gate {
            if disposed { return nil }
            if active != nil { throw InvalidOperationException("A turn run is already active.") }
            let run = RunCancellation(ReleaseRun)
            active = run
            if let deferred = deferredSetupAbort {
                deferredSetupAbort = nil
                if pendingAbortReason != nil && deferred.IsCancellationRequested { run.RequestCancellation() }
            }
            let _ = runStarted?.TrySetResult()
            runStarted = nil
            return run
        }
    }

    internal func TryObserveActiveRun(out started Task) bool {
        lock gate {
            started = Task.CompletedTask
            if active != nil { return true }
            if disposed { return false }
            runStarted ??= TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            started = runStarted!!.Task
            return false
        }
    }

    internal func AbortAsync(preserveLifecycle bool = false) Task {
        lock gate {
            if disposed { return Task.CompletedTask }
            let foreground = if let run = active { run.CancelAsync() } else { setup.CancelAsync() }
            if preserveLifecycle { return foreground }
            let background = lifecycle.CancelAsync()
            return Task.WhenAll(foreground, background)
        }
    }

    internal func AbortUserWorkAsync(reason string, itemInFlight bool) Task {
        lock gate {
            if disposed { return Task.CompletedTask }
            pendingAbortReason = reason
            let foreground = if let run = active { run.CancelAsync() } else { setup.CancelAsync() }
            deferredSetupAbort = if active == nil && itemInFlight { setup.Token } else { nil }
            if active == nil && !itemInFlight { pendingAbortReason = nil }
            return Task.WhenAll(foreground, lifecycle.CancelAsync())
        }
    }

    internal func ClearFinishedSetupAbort() {
        lock gate {
            deferredSetupAbort = nil
            if active == nil { pendingAbortReason = nil }
        }
    }

    internal func InterruptAttemptAsync() Task {
        lock gate {
            if active?.MainToken.IsCancellationRequested != true && deferredSetupAbort == nil {
                pendingAbortReason = nil
            }
            if let run = active { return run.InterruptAttemptAsync() }
            return Task.CompletedTask
        }
    }

    internal func FinishRun(run RunCancellation, setupToken CancellationToken) bool {
        // The end receipt calls this at its commit boundary. Later aborts target setup, not this run.
        lock gate {
            if object.ReferenceEquals(active, run) { active = nil }
            pendingAbortReason = nil
            return run.MainToken.IsCancellationRequested || setupToken.IsCancellationRequested
        }
    }

    private func ReleaseRun(run RunCancellation) {
        lock gate {
            if object.ReferenceEquals(active, run) { active = nil }
        }
    }

    public func Dispose() {
        lock gate {
            if disposed { return }
            disposed = true
            let _ = runStarted?.TrySetResult()
            runStarted = nil
            active?.RequestCancellation()
            setup.Request()
            lifecycle.Request()
            setup.Dispose()
            lifecycle.Dispose()
        }
    }
}

internal sealed class RunCancellation : IDisposable {
    private let gate object = Object()
    private let release Action[RunCancellation]
    private let main TurnCancellationSignal = TurnCancellationSignal()
    private let http TurnCancellationSignal = TurnCancellationSignal()
    private let registration NonblockingCancellationRegistration
    private var active AttemptCancellation? = nil
    private var disposed bool
    internal prop MainToken CancellationToken -> main.Token

    internal init(release Action[RunCancellation]) {
        this.release = release
        registration = http.Link(main.Token)
    }

    internal func BeginAttempt() AttemptCancellation {
        lock gate {
            ObjectDisposedException.ThrowIf(disposed, this)
            if active != nil { throw InvalidOperationException("An attempt is already active.") }
            let attempt = AttemptCancellation(http.Token, ReleaseAttempt)
            active = attempt
            return attempt
        }
    }

    internal func CancelAsync() Task -> main.CancelAsync()
    internal func RequestCancellation() -> main.Request()

    internal func TryStartBackoff(clock TimeProvider) int64? -> main.TryStartTiming(clock)
    internal prop CancelledAt int64? -> main.CancelledAt

    internal func InterruptAttemptAsync() Task {
        lock gate {
            if let attempt = active { return attempt.InterruptAsync() }
            return Task.CompletedTask
        }
    }

    private func ReleaseAttempt(attempt AttemptCancellation) {
        lock gate {
            if object.ReferenceEquals(active, attempt) { active = nil }
        }
    }

    public func Dispose() {
        lock gate {
            if disposed { return }
            if active != nil { throw InvalidOperationException("An attempt is still active.") }
            disposed = true
            registration.Dispose()
            http.Dispose()
            main.Dispose()
        }
        release(this)
    }
}

internal sealed class AttemptCancellation : IDisposable {
    private let release Action[AttemptCancellation]
    private let interrupt TurnCancellationSignal = TurnCancellationSignal()
    private let request TurnCancellationSignal = TurnCancellationSignal()
    private let runRegistration NonblockingCancellationRegistration
    private let interruptRegistration NonblockingCancellationRegistration
    private var fired int32
    internal prop HttpToken CancellationToken -> request.Token
    internal prop InterruptToken CancellationToken -> interrupt.Token

    internal init(httpRegistration CancellationToken, release Action[AttemptCancellation]) {
        this.release = release
        runRegistration = NonblockingCancellationRegistration(httpRegistration.Register(() -> Signal(TurnCancellationSource.Main)))
        interruptRegistration = NonblockingCancellationRegistration(interrupt.Token.Register(() -> Signal(TurnCancellationSource.Interrupt)))
    }

    internal prop FiredSource TurnCancellationSource {
        get {
            let sources = Volatile.Read(in fired)
            return if (sources & int32(TurnCancellationSource.Main)) != 0 { TurnCancellationSource.Main }
                else { TurnCancellationSource(sources) }
        }
    }

    private func Signal(origin TurnCancellationSource) {
        let _ = Interlocked.Or(ref fired, int32(origin))
        request.Request()
    }

    internal func InterruptAsync() Task -> interrupt.CancelAsync()

    public func Dispose() {
        release(this)
        interruptRegistration.Dispose()
        runRegistration.Dispose()
        request.Dispose()
        interrupt.Dispose()
    }
}

internal sealed class TurnCancellationSignal : IDisposable {
    private let source CancellationTokenSource = CancellationTokenSource()
    private let gate object = Object()
    private var stopping Task? = nil
    private var timingClock TimeProvider? = nil
    private var cancelledAt int64? = nil
    private var disposed bool
    internal let Token CancellationToken

    internal init() { Token = source.Token }

    internal func TryStartTiming(clock TimeProvider) int64? {
        lock gate {
            if disposed || stopping != nil { return nil }
            timingClock = clock
            return clock.GetTimestamp()
        }
    }

    internal prop CancelledAt int64? {
        get { lock gate { return cancelledAt } }
    }

    internal func Link(parent CancellationToken) NonblockingCancellationRegistration ->
        NonblockingCancellationRegistration(parent.Register(Request))

    internal func CancelAsync() Task {
        lock gate {
            if disposed { return Task.CompletedTask }
            Signal()
            return stopping!!
        }
    }

    internal func Request() {
        lock gate {
            if !disposed { Signal() }
        }
    }

    private func Signal() {
        if stopping != nil { return }
        // CancelAsync marks the token before its callbacks are delivered.
        cancelledAt = timingClock?.GetTimestamp()
        stopping = source.CancelAsync()
    }

    public func Dispose() {
        var pending Task?
        lock gate {
            if disposed { return }
            disposed = true
            pending = stopping
        }
        // A cancellation callback may be waiting for the very attempt being retired.
        if pending == nil || pending.IsCompleted {
            DisposeSource(pending)
        } else {
            pending.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> DisposeSource(pending))
        }
    }

    private func DisposeSource(pending Task?) {
        let _ = pending?.Exception
        source.Dispose()
    }
}
