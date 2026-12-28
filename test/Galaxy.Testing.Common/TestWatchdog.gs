package Galaxy.Testing.Common

import System

public shared class TestWatchdog {
    // Bounds the test driver's wait, not the lifetime of a gated worker or a product deadline.
    public let Timeout TimeSpan = TimeSpan.FromSeconds(30)
}
