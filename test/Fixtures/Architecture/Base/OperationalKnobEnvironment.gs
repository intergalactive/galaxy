package Galaxy.Base.Configuration

import System

internal shared class OperationalKnobEnvironment {
    internal func TriggerRedactionRefresh() { let _ = Environment.GetEnvironmentVariable("GH_TOKEN") }
}
