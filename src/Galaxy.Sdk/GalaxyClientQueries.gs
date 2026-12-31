package Galaxy.Sdk

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Diagnostics
import System.Diagnostics.CodeAnalysis
import System.Text.Json
import System.Text.Json.Serialization.Metadata
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

public partial class GalaxyClient {
    private let lifecycleQueue Channel[LifecycleDelivery] =
        Channel.CreateUnbounded[LifecycleDelivery](UnboundedChannelOptions{SingleReader: true})
    private var lifecycleHandlers []LifecycleSubscription = Array.Empty[LifecycleSubscription]()
    private var lifecycleDispatching int32

    // Generated server-scope methods over the current connection; each call needs a connected client.
    public let Rpc ServerRpcProxy

    public async func ListSessionsAsync(filter SessionListOptions? = nil,
                                        cancellationToken CancellationToken = default(CancellationToken)) Task[IReadOnlyList[SessionMetadata]] {
        let parameters = SessionListParams{Filter: SdkSessionMetadata.Filter(filter)}
        let result = await CallMetadataQueryAsync("session.list",
            JsonSerializer.SerializeToElement(parameters, RpcJsonContext.Default.SessionListParams),
            RpcJsonContext.Default.SessionListResult, cancellationToken).ConfigureAwait(false)
        return SdkSessionMetadata.MapAll(result.Sessions, "session.list")
    }

    public async func GetSessionMetadataAsync(sessionId string,
                                              cancellationToken CancellationToken = default(CancellationToken)) Task[SessionMetadata?] {
        if sessionId == nil { throw ArgumentNullException(nameof(sessionId)) }
        let parameters = SessionGetMetadataParams{SessionId: sessionId}
        let result = await CallMetadataQueryAsync("session.getMetadata",
            JsonSerializer.SerializeToElement(parameters, RpcJsonContext.Default.SessionGetMetadataParams),
            RpcJsonContext.Default.SessionGetMetadataResult, cancellationToken).ConfigureAwait(false)
        guard let session = result.Session else { return nil }
        return SdkSessionMetadata.Map(session, "session.getMetadata")
    }

    private async func CallMetadataQueryAsync[T class](method string, parameters JsonElement,
                                                      type JsonTypeInfo[T], token CancellationToken) Task[T] {
        try { return await CallServerQueryAsync(method, parameters, type, token).ConfigureAwait(false) }
        catch (error JsonException) { throw GalaxyProtocolException("The $method response has invalid metadata.", error) }
    }

    public async func GetLastSessionIdAsync(cancellationToken CancellationToken = default(CancellationToken)) Task[string?] {
        let result = await CallServerQueryAsync("session.getLastId",
            JsonSerializer.SerializeToElement(SessionGetLastIdParams(), RpcJsonContext.Default.SessionGetLastIdParams),
            RpcJsonContext.Default.SessionGetLastIdResult, cancellationToken).ConfigureAwait(false)
        return result.SessionId
    }

    // Experimental like session.setForeground; the last caller wins across clients.
    @Experimental("GALAXY0001")
    public async func SetForegroundSessionIdAsync(sessionId string,
                                                  cancellationToken CancellationToken = default(CancellationToken)) Task {
        if sessionId == nil { throw ArgumentNullException(nameof(sessionId)) }
        let parameters = JsonSerializer.SerializeToElement(SessionSetForegroundParams{SessionId: sessionId},
            RpcJsonContext.Default.SessionSetForegroundParams)
        let _ = await CallFeatureAsync("session", "session.setForeground", parameters, cancellationToken).ConfigureAwait(false)
    }

    public func OnLifecycle(handler Action[SessionLifecycleChange]) IDisposable -> AddLifecycle(nil, handler)

    public func OnLifecycle(type string, handler Action[SessionLifecycleChange]) IDisposable {
        if type == nil { throw ArgumentNullException(nameof(type)) }
        return AddLifecycle(type, handler)
    }

    private func AddLifecycle(type string?, handler Action[SessionLifecycleChange]) IDisposable {
        if handler == nil { throw ArgumentNullException(nameof(handler)) }
        let subscription = LifecycleSubscription(type, handler, RemoveLifecycle)
        lock gate {
            let updated = List[LifecycleSubscription](lifecycleHandlers)
            updated.Add(subscription)
            lifecycleHandlers = updated.ToArray()
        }
        if Interlocked.Exchange(ref lifecycleDispatching, 1) == 0 { SdkClientConnection.Observe(DispatchLifecycleAsync()) }
        return subscription
    }

    private func RemoveLifecycle(subscription LifecycleSubscription) {
        lock gate {
            let updated = List[LifecycleSubscription](lifecycleHandlers)
            if updated.Remove(subscription) { lifecycleHandlers = updated.ToArray() }
        }
    }

    // Runs under the gate from Notify: it only parses and enqueues.
    private func RouteLifecycleLocked(parameters JsonElement?) {
        if lifecycleHandlers.Length == 0 { return }
        guard let payload = parameters, let change = SdkSessionMetadata.ReadLifecycle(payload) else { return }
        let _ = lifecycleQueue.Writer.TryWrite(LifecycleDelivery(change, lifecycleHandlers))
    }

    private async func DispatchLifecycleAsync() Task {
        let reader = lifecycleQueue.Reader
        while await reader.WaitToReadAsync().ConfigureAwait(false) {
            while reader.TryRead(out let delivery) {
                // Handlers must not inherit the trace of the connection reader.
                Activity.Current = nil
                for subscription in delivery.Handlers {
                    if subscription.Disposed { continue }
                    if let type = subscription.Type {
                        if !string.Equals(type, delivery.Change.Type, StringComparison.Ordinal) ||
                           type is not (SessionLifecycleEventType.SessionCreated or SessionLifecycleEventType.SessionUpdated or
                                        SessionLifecycleEventType.SessionDeleted) { continue }
                    }
                    try { subscription.Handler.Invoke(delivery.Change) }
                    catch (error Exception) { sessionEventLog?.LogCallbackError("lifecycle handler", delivery.Change.Type, error) }
                }
            }
        }
    }

    // Disconnect removes the session from routing only if it is still the registered object.
    private func ReleaseSession(session GalaxySession) {
        lock gate {
            if sessions.TryGetValue(session.Id, out let current) && Object.ReferenceEquals(current, session) {
                let _ = sessions.Remove(session.Id)
            }
        }
    }

    private class LifecycleSubscription(Type string?, Handler Action[SessionLifecycleChange],
                                        remove Action[LifecycleSubscription]) : IDisposable {
        private var disposed int32
        internal prop Disposed bool -> Interlocked.CompareExchange(ref disposed, 0, 0) != 0
        public func Dispose() {
            if Interlocked.Exchange(ref disposed, 1) == 0 { remove.Invoke(this) }
        }
    }

    private data class LifecycleDelivery(Change SessionLifecycleChange, Handlers []LifecycleSubscription) { }
}
