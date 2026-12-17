package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.FeatureFlags
import System
import System.Collections.Generic
import System.Runtime.ExceptionServices
import System.Threading
import System.Threading.Tasks

internal class SessionScope : IDisposable, IAsyncDisposable {
    internal let Engine EngineScope
    internal let State ScopeSlots = ScopeSlots()
    internal let Tasks OwnedTaskScope = OwnedTaskScope()
    internal let FeatureFlags SetOnce[FeatureFlagService] = SetOnce[FeatureFlagService]()
    private let featureFlagsGate object = Object()
    private var closingFeatureFlags bool = false
    private let registration CancellationTokenRegistration

    internal init(engine EngineScope, caller CancellationToken) {
        Engine = engine
        // A linked CTS can wait for a running parent callback during disposal.
        // RequestShutdown dispatches callbacks asynchronously on our own source.
        registration = caller.Register(() -> Tasks.RequestShutdown())
    }

    internal func InitializeFeatureFlags(
        isExperimentalMode bool = false,
        hostBaseMap IReadOnlyDictionary[string, bool]? = nil,
        settings FeatureFlagSettingsInput? = nil,
        initialOverrides IReadOnlyDictionary[string, bool]? = nil
    ) FeatureFlagService {
        var created FeatureFlagService? = nil
        let service = FeatureFlagService(
            Engine.EffectiveProviderGates(),
            isExperimentalMode,
            hostBaseMap,
            settings,
            initialOverrides,
            () -> created != nil && FeatureFlags.TryGet(out let current) && Object.ReferenceEquals(current, created) && !Tasks.IsShuttingDown
        )
        created = service

        var rejectDisposed = false
        var rejectDuplicate = false
        lock featureFlagsGate {
            if closingFeatureFlags || Tasks.IsShuttingDown {
                rejectDisposed = true
            } else if !FeatureFlags.TrySet(service) {
                rejectDuplicate = true
            }
        }
        if rejectDisposed {
            service.Dispose()
            throw ObjectDisposedException("SessionScope")
        }
        if rejectDuplicate {
            service.Dispose()
            throw InvalidOperationException("Session feature-flag service has already been initialized.")
        }
        return service
    }

    private func CloseFeatureFlags() {
        var flags FeatureFlagService? = nil
        lock featureFlagsGate {
            closingFeatureFlags = true
            if FeatureFlags.TryGet(out let existing) {
                flags = existing
            }
        }
        flags?.Dispose()
    }

    public func Dispose() {
        let _ = registration.Unregister()
        CloseFeatureFlags()
        Tasks.Dispose()
        Engine.RemoveSession(this)
    }

    public func DisposeAsync() ValueTask -> DisposeAsync(TimeSpan.FromSeconds(30), TimeProvider.System)

    internal async func DisposeAsync(budget TimeSpan, clock TimeProvider) ValueTask {
        ArgumentNullException.ThrowIfNull(clock)
        if budget < TimeSpan.Zero {
            throw ArgumentOutOfRangeException("budget")
        }
        CloseFeatureFlags()
        let completion = Tasks.DisposeAsync().AsTask()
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
