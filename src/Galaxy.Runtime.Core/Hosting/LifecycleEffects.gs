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
            // Extensions have a separate, restricted custom-notification endpoint.
            if request.CallerExtensionId != nil { throw SessionHost.FallThrough() }
            let route = session.Route!!
            if let record = request.RecordedEvent {
                if record.Key.Generation != route.Key.Generation || record.Key.Id != route.Key.Id {
                    throw OutboundCallback.ClosedError()
                }
                await session.Engine.Routes.ForwardRecordedAsync(record).ConfigureAwait(false)
            } else {
                await EmitCheckedAsync(route.Events, request.Params, token).ConfigureAwait(false)
            }
            return CallbackResult(JsonElement.Parse("null"))
        }

        private async func EmitCheckedAsync(core SessionEventCore, data JsonElement, token CancellationToken) Task {
            try {
                await EmitAsync(core, data, token).ConfigureAwait(false)
            } catch (error EventEmissionException) {
                throw StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams, error.Message, nil))
            }
        }

        private async func EmitAsync(core SessionEventCore, data JsonElement, token CancellationToken) Task {
            let _ = await HostEventEmitBridge.EmitAsync(core, data, token).ConfigureAwait(false)
        }
    }
}
