package Galaxy.Architecture.Tests

import Galaxy.Testing.Common
import System.Runtime.CompilerServices

internal shared class TestWorkerInitializer {
    @ModuleInitializer
    internal func Initialize() -> TestWorkerPool.EnsureHeadroom()
}
