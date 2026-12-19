package Galaxy.Testing.Common

import System
import System.Threading

public shared class TestWorkerPool {
    public func EnsureHeadroom() {
        if Environment.ProcessorCount > 4 { return }
        ThreadPool.GetMinThreads(out let workers, out let io)
        ThreadPool.GetMaxThreads(out let limit, out _)
        // Contention tests deliberately block callbacks while unrelated work must still be runnable.
        let floor = Math.Min(8, limit)
        if workers < floor { let _ = ThreadPool.SetMinThreads(floor, io) }
    }
}
