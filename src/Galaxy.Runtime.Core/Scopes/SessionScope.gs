package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import System
import System.Runtime.ExceptionServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal class SessionScope : IDisposable, IAsyncDisposable {
    internal let Engine EngineScope
    internal let PublicId string
    internal let CallerCancellation CancellationToken
    internal let HostEvents SessionHostEvents
    internal let State ScopeSlots = ScopeSlots()
    internal let Tasks OwnedTaskScope = OwnedTaskScope()
    private let registration CancellationTokenRegistration

    internal init(engine EngineScope, caller CancellationToken, publicId string) {
        ArgumentException.ThrowIfNullOrEmpty(publicId)
        Engine = engine
        PublicId = publicId
        CallerCancellation = caller
        HostEvents = SessionHostEvents(engine.HostEvents, engine.Clock, caller, Tasks)
        // A linked CTS can wait for a running parent callback during disposal.
        // RequestShutdown dispatches callbacks asynchronously on our own source.
        let _ = Tasks.Token.Register(HostEvents.Dispose)
        registration = caller.Register(() -> Tasks.RequestShutdown())
    }

    internal func TryPublishHostEvent(kind string, payload JsonElement) bool {
        return !CallerCancellation.IsCancellationRequested && !Tasks.IsShuttingDown &&
            Engine.Process.HostEvents.IsAddressed(Engine.HostEvents) &&
            HostEvents.TryEnqueue(HostEvent(kind, payload, this))
    }

    public func Dispose() {
        let _ = registration.Unregister()
        Tasks.Dispose()
        HostEvents.Dispose()
        Engine.RemoveSession(this)
    }

    public func DisposeAsync() ValueTask -> DisposeAsync(TimeSpan.FromSeconds(30), TimeProvider.System)

    internal async func DisposeAsync(budget TimeSpan, clock TimeProvider) ValueTask {
        ArgumentNullException.ThrowIfNull(clock)
        if budget < TimeSpan.Zero {
            throw ArgumentOutOfRangeException("budget")
        }
        let completion = Tasks.DisposeAsync().AsTask()
        HostEvents.Dispose()
        if Tasks.IsShuttingDown {
            let _ = registration.Unregister()
        }
        let report = await BoundedTeardown.DrainAsync(
            "session tasks", budget, clock, completion
        ).ConfigureAwait(false)
        if report.FaultedSteps.Count != 0 {
            ExceptionDispatchInfo.Capture(report.FaultedSteps[0].Fault!!).Throw()
        }
        Engine.RemoveSession(this)
        if report.TimedOut {
            throw TimeoutException(report.FormatSummary())
        }
    }
}
