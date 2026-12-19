package Galaxy.Runtime.Core

import System.Collections.Generic
import System.Text.Json

internal class ConnectionRegistry {
    internal let ExternalTools Dictionary[string, JsonElement] = Dictionary[string, JsonElement]()
    internal let Commands Dictionary[string, JsonElement] = Dictionary[string, JsonElement]()
    internal let Workflows Dictionary[string, JsonElement] = Dictionary[string, JsonElement]()
    internal let Providers Dictionary[string, JsonElement] = Dictionary[string, JsonElement]()
    internal let CallbackFlags Dictionary[string, bool] = Dictionary[string, bool]()
    internal let PendingCallbackOwnership Dictionary[int64, SessionScope] = Dictionary[int64, SessionScope]()
}
