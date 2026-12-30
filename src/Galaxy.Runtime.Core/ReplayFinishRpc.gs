package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class ReplayFinishRpc {
    // Only a `--replay` runtime installs the method, so only it lists the stable `replay` feature.
    internal func Register(registry NativeHandlerRegistry, launch LaunchConfiguration) {
        if launch.ReplayRecordingPath == nil {
            registry.DeclareLeafProvided("server", "replay.finish")
            return
        }
        registry.RegisterServerWithConnection("replay.finish", (connection, args, token) -> Finish(connection, args, token))
    }

    private func Finish(connection ConnectionScope, args JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        if !(args.ValueKind is JsonValueKind.Object or JsonValueKind.Undefined or JsonValueKind.Null) {
            throw StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams, "Invalid params", nil))
        }
        let run = connection.Engine.Fetch.ReplayRun ?? throw System.InvalidOperationException("Replay is not enabled.")
        return Task.FromResult(run.Finish())
    }
}
