package Galaxy.Base.Tests

import System
import System.Threading
import System.Threading.Tasks

internal shared class TestLiveness {
    // Bounds the test driver's wait, not the lifetime of a gated worker or a product deadline.
    internal let Watchdog TimeSpan = TimeSpan.FromSeconds(30)

    internal func RunDedicated(action Action) Task {
        return Task.Factory.StartNew(action, CancellationToken.None,
            TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach, TaskScheduler.Default)
    }

    internal func RunDedicated[T](action Func[T]) Task[T] {
        return Task.Factory.StartNew[T](action, CancellationToken.None,
            TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach, TaskScheduler.Default)
    }
}
