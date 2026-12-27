package Galaxy.Runtime.Core.Hosting

import Galaxy.Runtime.Core.Events
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class LifecycleEffects {
    internal let Names []string = []string{
        "exit_plan_mode", "has_active_background_work", "managed_plugin_admission",
        "managed_plugin_retry", "permission_request_handler", "prepare_native_shutdown",
        "redeem_permission_recommendation", "schedule_resolve_command", "session_management_create",
        "session_management_close", "start_subagent"
    }

    internal class EmitEventEffect() : NativeEffect(SessionHostEffectDomain.Lifecycle) {
        internal override async func InvokeAsync(session SessionScope, request SessionHostEffectRequest,
                                                 token CancellationToken) Task[CallbackReply] {
            let route = session.Route ?? throw StructuredRequestException(
                SessionPreparation.UnknownSession(request.Effect, request.SessionId))
            let fromExtension = request.CallerExtensionId != nil
            if let record = request.RecordedEvent {
                if fromExtension {
                    throw StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams,
                        "Extensions cannot forward recorded events.", nil))
                }
                if record.Key.Generation != route.Key.Generation || record.Key.Id != route.Key.Id {
                    throw OutboundCallback.ClosedError()
                }
                await session.Engine.Routes.ForwardRecordedAsync(record).ConfigureAwait(false)
                return Reply(record)
            }
            return await EmitCheckedAsync(route.Events, request.Params, token, fromExtension).ConfigureAwait(false)
        }

        private async func EmitCheckedAsync(core SessionEventCore, data JsonElement, token CancellationToken,
                                            fromExtension bool) Task[CallbackReply] {
            try {
                let record = await HostEventEmitBridge.EmitAsync(core, data, token, fromExtension).ConfigureAwait(false)
                return Reply(record)
            } catch (error EventEmissionException) {
                throw StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams, error.Message, nil))
            }
        }

        private func Reply(record RecordedSessionEvent?) CallbackReply ->
            CallbackResult(JsonElement.Parse(if record == nil { "{\"id\":null}" } else { "{\"id\":\"${record.Id}\"}" }))
    }
}
