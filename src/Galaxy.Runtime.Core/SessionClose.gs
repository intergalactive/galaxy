package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Contracts
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class SessionClose {
    internal func Register(registry NativeHandlerRegistry) {
        registry.RegisterServerWithConnection("session.detach", (connection, args, token) ->
            InvokeAsync(connection, args, SessionShutdownKind.LastOwnerDetached, token))
        registry.RegisterServerWithConnection("session.destroy", (connection, args, token) ->
            InvokeAsync(connection, args, SessionShutdownKind.Destroy, token))
    }

    private async func InvokeAsync(connection ConnectionScope, args JsonElement, kind SessionShutdownKind,
                                   token CancellationToken) Task[JsonElement] {
        let id = if args.ValueKind == JsonValueKind.Object { SessionCreate.Text(args, "sessionId") } else { nil }
        if id == nil || !SessionId.IsValid(id) { throw SessionCreate.Invalid(InterfaceStrings.Format("SX-007", 1)) }
        if kind == SessionShutdownKind.LastOwnerDetached {
            // With no ownerless timer, closeIfIdle does not change the last-owner rule.
            let _ = SessionCreate.Flag(args, "closeIfIdle")
        }
        let success = await connection.ReleaseSessionAttachmentAsync(id, kind, token).ConfigureAwait(false)
        return JsonSerializer.SerializeToElement(SessionCloseResult{Success: success}, RpcJsonContext.Default.SessionCloseResult)
    }
}
