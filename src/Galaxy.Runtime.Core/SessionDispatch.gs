package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import System
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class SessionDispatch {
    internal func NeedsLifecycle(method string) bool ->
        method is "session.extensions.enable" or "session.extensions.disable" or "session.extensions.reload" or
                  "session.extensions.reconcile" or "session.plugins.reload" or "session.customizations.reload"

    internal func BypassesBarrier(method string, args JsonElement) bool {
        if method is "session.permissions.pendingRequests" or "session.permissions.handlePendingPermissionRequest" or
                     "session.tools.handlePendingToolCall" or "session.mcp.oauth.cancelFlow" or FeatureFlagRpc.ReadMethod or
                     SessionShutdownRpc.Method {
            return true
        }
        return method == "session.eventLog.read" && args.ValueKind == JsonValueKind.Object &&
            (!args.TryGetProperty("direction", out let direction) ||
             (direction.ValueKind == JsonValueKind.String && direction.GetString() == "forward")) &&
            args.TryGetProperty("waitMs", out let delay) && delay.ValueKind == JsonValueKind.Number &&
            delay.TryGetDouble(out let wait) && wait > 0.0
    }

    internal async func InvokeAsync[T](session SessionScope, method string, args JsonElement, token CancellationToken,
                                       invoke Func[Task[T]], hooks RequestPipelineHooks? = nil) Task[T] {
        using let owner = LockOwnerScope.Enter()
        let lifecycle = await EnterLifecycleAsync(session, method, token, hooks?.EnterLifecycleLock).ConfigureAwait(false)
        var barrier IDisposable? = nil
        try {
            barrier = await EnterBarrierAsync(session, method, args, token, hooks?.EnterSessionBarrier).ConfigureAwait(false)
            let pending = invoke()
            return await pending.ConfigureAwait(false)
        } finally {
            barrier?.Dispose()
            lifecycle?.Dispose()
        }
    }

    private func EnterLifecycleAsync(session SessionScope, method string, token CancellationToken,
                                    enter Func[SessionScope, CancellationToken, ValueTask[IDisposable?]]?) ValueTask[IDisposable?] {
        if !NeedsLifecycle(method) { return ValueTask[IDisposable?](default(IDisposable?)) }
        if enter != nil { return enter(session, token) }
        return TakeWriteAsync(session.Route!!.Locks.Lifecycle, method, token)
    }

    private func EnterBarrierAsync(session SessionScope, method string, args JsonElement, token CancellationToken,
                                  enter Func[SessionScope, CancellationToken, ValueTask[IDisposable?]]?) ValueTask[IDisposable?] {
        if BypassesBarrier(method, args) { return ValueTask[IDisposable?](default(IDisposable?)) }
        if !NeedsLifecycle(method) && enter != nil { return enter(session, token) }
        return TakeReadAsync(session.Route!!.Locks.Dispatch, token)
    }

    private async func TakeWriteAsync(rw RecursiveReadWriteLock, method string, token CancellationToken) ValueTask[IDisposable?] {
        let held = await rw.AcquireWriteAsync(method, token).ConfigureAwait(false)
        return held
    }

    private async func TakeReadAsync(rw RecursiveReadWriteLock, token CancellationToken) ValueTask[IDisposable?] {
        let held = await rw.AcquireReadAsync(token).ConfigureAwait(false)
        return held
    }
}
