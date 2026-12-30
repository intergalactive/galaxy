package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Contracts
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class SessionShutdownRpc {
    internal const Method string = "session.shutdown"
    private let nullResult JsonElement = JsonElement.Parse("null")

    internal func Register(registry NativeHandlerRegistry) ->
        registry.RegisterSessionWithScope(Method, HandleAsync)

    private async func HandleAsync(session SessionScope, args JsonElement, token CancellationToken) Task[JsonElement] {
        let options = if args.ValueKind == JsonValueKind.Object { args } else { default(JsonElement) }
        let type = (if options.ValueKind == JsonValueKind.Object { SessionCreate.Text(options, "type") } else { nil }) ??
            SessionShutdownParamsType.Routine
        if type is not (SessionShutdownParamsType.Routine or SessionShutdownParamsType.Error) {
            throw SessionCreate.Invalid(InterfaceStrings.Format("SX-005", []StringSlot{
                StringSlot("label", "shutdown type"), StringSlot("value", type), StringSlot("values", "routine, error")}))
        }
        let reason = if options.ValueKind == JsonValueKind.Object { SessionCreate.Text(options, "reason") } else { nil }
        // Session-end hooks arrive later; until then there is nothing to detach.
        let _ = SessionCreate.Flag(options, "detachSessionEndHooks")
        await session.ShutdownAsync(SessionShutdownKind.ServerShutdown, token, shutdownType: type,
            errorReason: reason).ConfigureAwait(false)
        return nullResult
    }
}
