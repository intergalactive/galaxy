package Galaxy.Base.Time

import System

internal shared class TestClockHookHost {
    public const IsCompiledIn bool = false

    public func CreateForProcess(hookValue string?) RuntimeClockScope {
        if !string.IsNullOrWhiteSpace(hookValue) {
            throw NotSupportedException(
                "Test clock hook (${RuntimeClock.HookEnvironmentVariable}) is not compiled into this build."
            )
        }
        return RuntimeClockScope(TimeProvider.System, false, nil)
    }
}
