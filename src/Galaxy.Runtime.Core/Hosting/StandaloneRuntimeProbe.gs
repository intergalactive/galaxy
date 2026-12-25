package Galaxy.Runtime.Core

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

public shared class StandaloneRuntimeProbe {
    public func SeedSession(process ProcessScope, serverId uint32, dispose Func[CancellationToken, Task]) {
        let engine = process.FindServer(serverId)!!
        let _ = engine.OpenSession(CancellationToken.None, disposeResource: (_, token) -> dispose(token))
    }

    public async func RunContainedProcessAsync(process ProcessScope, serverId uint32) Task[int32] {
        let execution = process.FindServer(serverId)!!.Execution.Bind(ExecutionPlacement.Host)
        let request = ExecutionSpawn([]string{"/bin/true"}, "/", Array.Empty[KeyValuePair[string, string]]())
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(10))
        await using let child = await execution.SpawnAsync(request, deadline.Token).ConfigureAwait(false)
        child.StandardInput.Dispose()
        return await child.WaitForExitAsync(deadline.Token).ConfigureAwait(false)
    }
}
