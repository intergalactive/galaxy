package Galaxy.Base.Time

import System

public class RuntimeClockScope : IDisposable {
    private let resource IDisposable?

    public prop Clock TimeProvider
    public prop IsHooked bool

    public init(clock TimeProvider, isHooked bool, resource IDisposable?) {
        ArgumentNullException.ThrowIfNull(clock)
        Clock = clock
        IsHooked = isHooked
        this.resource = resource
    }

    public func Dispose() {
        resource?.Dispose()
    }
}

public shared class RuntimeClock {
    public const HookEnvironmentVariable string = "GALAXY_TEST_CLOCK"

    public prop IsTestHookCompiledIn bool {
        get -> TestClockHookHost.IsCompiledIn
    }

    // Dedicated release-stripped test-clock hook reader (ADR-0002); kept separate from
    // the 01 §11.1 operational-knob allowlist and explicitly authorized in the IL guard.
    public func CreateForProcess() RuntimeClockScope {
        let hookValue = Environment.GetEnvironmentVariable(HookEnvironmentVariable)
        return TestClockHookHost.CreateForProcess(hookValue)
    }

    public func CreateForHookValue(hookValue string?) RuntimeClockScope {
        return TestClockHookHost.CreateForProcess(hookValue)
    }
}
