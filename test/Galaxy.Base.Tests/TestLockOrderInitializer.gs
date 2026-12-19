package Galaxy.Base.Tests

import Galaxy.Base.Concurrency
import Galaxy.Testing.Common
import System.Runtime.CompilerServices

public shared class TestLockOrderInitializer {
    @ModuleInitializer
    public func Initialize() {
        LockOrderChecker.EnableDefaultForTests()
        TestWorkerPool.EnsureHeadroom()
    }
}
