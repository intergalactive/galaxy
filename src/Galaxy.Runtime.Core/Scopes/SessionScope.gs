package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import System
import System.Runtime.ExceptionServices
import System.Threading
import System.Threading.Tasks

internal class SessionScope : IDisposable, IAsyncDisposable {
    internal let Connection ConnectionScope
    internal prop Engine EngineScope -> Connection.Engine
    internal let State ScopeSlots = ScopeSlots()
    internal let Tasks OwnedTaskScope

    internal init(connection ConnectionScope, caller CancellationToken) {
        Connection = connection
        Tasks = OwnedTaskScope(caller)
    }

    public func Dispose() {
        Tasks.Dispose()
        Connection.Detach(this)
    }

    public async func DisposeAsync() ValueTask {
        let completion = Tasks.DisposeAsync().AsTask()
        let report = await BoundedTeardown.DrainAsync(
            "session tasks", TimeSpan.FromSeconds(30), TimeProvider.System, completion
        ).ConfigureAwait(false)
        if report.FaultedSteps.Count != 0 {
            ExceptionDispatchInfo.Capture(report.FaultedSteps[0].Fault!!).Throw()
        }
        Connection.Detach(this)
        if report.TimedOut {
            throw TimeoutException(report.FormatSummary())
        }
    }
}
