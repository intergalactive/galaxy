package Galaxy.Base.Time

import Galaxy.Base.Configuration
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

    public func CreateForProcess() RuntimeClockScope {
        let hookValue = OperationalKnobEnvironment.Get(OperationalKnob.TestClock)
        return TestClockHookHost.CreateForProcess(hookValue)
    }

    public func CreateForHookValue(hookValue string?) RuntimeClockScope {
        return TestClockHookHost.CreateForProcess(hookValue)
    }
}
