package Galaxy.Base.Tests

import Galaxy.Testing.Common
import System
import System.Threading
import System.Threading.Tasks

internal shared class TestLiveness {
    internal let Watchdog TimeSpan = TestWatchdog.Timeout

    internal func RunDedicated(action Action) Task {
        return Task.Factory.StartNew(action, CancellationToken.None,
            TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach, TaskScheduler.Default)
    }

    internal func RunDedicated[T](action Func[T]) Task[T] {
        return Task.Factory.StartNew[T](action, CancellationToken.None,
            TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach, TaskScheduler.Default)
    }
}
