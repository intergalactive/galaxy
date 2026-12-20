package Galaxy.Runtime.Core

import System
import System.Threading
import System.Threading.Tasks

public shared class StandaloneRuntimeProbe {
    public func SeedSession(process ProcessScope, serverId uint32, dispose Func[CancellationToken, Task]) {
        let engine = process.FindServer(serverId)!!
        let _ = engine.OpenSession(CancellationToken.None, disposeResource: (_, token) -> dispose(token))
    }
}
