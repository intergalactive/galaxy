package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import System
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class SessionLogRpc {
    internal const Method string = "session.log"
    // Interim default for every level until the contract names one.
    internal const DefaultType string = "notification"

    internal func Register(registry NativeHandlerRegistry) ->
        registry.RegisterSessionWithScope(Method, HandleAsync)

    private async func HandleAsync(session SessionScope, args JsonElement, token CancellationToken) Task[JsonElement] {
        if args.ValueKind != JsonValueKind.Object { throw SessionCreate.Invalid("message must be a valid string.") }
        let message = SessionCreate.Text(args, "message") ?? throw SessionCreate.Invalid("message must be a valid string.")
        let level = SessionCreate.Text(args, "level") ?? SessionLogParamsLevel.Info
        let type = SessionCreate.Text(args, "type") ?? DefaultType
        let ephemeral = SessionCreate.Flag(args, "ephemeral")
        let url = SessionCreate.Text(args, "url")
        let tip = SessionCreate.Text(args, "tip")
        let builder SessionEventBuilder = switch level {
            case SessionLogParamsLevel.Info: SessionInfoEventBuilder(SessionInfoType(type), message).WithUrl(url).WithTip(tip)
            case SessionLogParamsLevel.Warning: SessionWarningEventBuilder(SessionWarningType(type), message).WithUrl(url)
            case SessionLogParamsLevel.Error: SessionErrorEventBuilder(SessionErrorType(type), message).WithUrl(url)
            default: throw SessionCreate.Invalid(InterfaceStrings.Format("SX-005", []StringSlot{
                StringSlot("label", "log level"), StringSlot("value", level), StringSlot("values", "info, warning, error")}))
        }
        let route = session.Route!!
        let recorded = await route.Events.EmitAsync(route.Key.Id,
            EventEmission(builder.EventType, builder.BuildRawData(), ephemeral), token).ConfigureAwait(false)
        return JsonSerializer.SerializeToElement(SessionLogResult{EventId: recorded.Id}, RpcJsonContext.Default.SessionLogResult)
    }
}
