package Galaxy.Base.Tests

import Galaxy.Base.Concurrency
import System.Runtime.CompilerServices

public shared class TestLockOrderInitializer {
    @ModuleInitializer
    public func Initialize() {
        LockOrderChecker.EnableDefaultForTests()
    }
}
