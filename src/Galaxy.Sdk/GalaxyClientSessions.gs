package Galaxy.Sdk

import Galaxy.Contracts
import System
import System.Text.Json
import System.Text.Json.Serialization.Metadata
import System.Threading
import System.Threading.Tasks

public partial class GalaxyClient {
    private let sessionInitialization SdkSessionInitialization = SdkSessionInitialization()

    public func ResumeSessionAsync(sessionId string, options SessionResumeOptions? = nil,
                                  cancellationToken CancellationToken = default(CancellationToken)) Task[SessionResumeResult] {
        let parameters = SessionResumeParams{
            SessionId: sessionId,
            ShellInitProfile: if let profile = options?.ShellInitProfile {
                SessionResumeParamsShellInitProfile(SdkSessionConfiguration.ShellProfile(profile))
            } else { nil },
            ShellProcessFlags: SdkSessionConfiguration.ShellFlags(options?.ShellProcessFlags),
            ShellToolProcessFlags: SdkSessionConfiguration.ShellFlags(options?.ShellToolProcessFlags)
        }
        return CallServerQueryAsync("session.resume",
            JsonSerializer.SerializeToElement(parameters, RpcJsonContext.Default.SessionResumeParams),
            RpcJsonContext.Default.SessionResumeResult, cancellationToken)
    }

    public async func CreateSessionAsync(config SessionConfig,
                                        cancellationToken CancellationToken = default(CancellationToken)) Task[GalaxySession] {
        let supplied = SdkSessionConfiguration(config, configuration.Options)
        let requested = supplied.RequestedId
        await StartAsync(cancellationToken, out let initialization).ConfigureAwait(false)
        let (generation, lifetime) = initialization
        let id = requested ?? Guid.NewGuid().ToString("D")
        using let signal = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, lifetime)
        try {
            return await sessionInitialization.RunAsync(id, signal.Token,
                settle -> CreateSessionCoreAsync(id, supplied, generation, signal.Token, settle)).ConfigureAwait(false)
        } catch (OperationCanceledException) {
            cancellationToken.ThrowIfCancellationRequested()
            if lifetime.IsCancellationRequested { throw SdkErrorMessages.InitializationInterrupted() }
            rethrow
        }
    }

    private async func CreateSessionCoreAsync(id string, supplied SdkSessionConfiguration, expectedGeneration int64,
                                              token CancellationToken, holdSlot Action[Task]) Task[GalaxySession] {
        let parameters = supplied.CreatePayload(id)
        var rpc SdkRpcRequests
        var session GalaxySession
        var prior GalaxySession?
        lock gate {
            rpc = InitializationRpc(expectedGeneration)
            let _ = sessions.TryGetValue(id, out prior)
            session = GalaxySession(id, sessionEventLog, nil, supplied.OnUserInputRequest, rpc, FeatureCall(), ReleaseSession,
                sessionInitialization)
            if let subscriber = supplied.OnEvent { let _ = session.On[SessionEvent](subscriber) }
            // Handlers are live before session.create, so the earliest external_tool.requested finds them.
            let _ = session.InstallTools(supplied.ToolHandlers())
            sessions[id] = session
        }
        var restoredOnSettlement bool? = nil
        try {
            let _ = await rpc.CallLifecycleAsync("session.create", parameters, token, holdSlot, SdkRpcSettlement(gate, (reply JsonElement?) -> {
                // Update routing before processing more events. Session cleanup stays off the reader.
                if let result = reply {
                    StoreCreation(session, result, expectedGeneration)
                } else {
                    restoredOnSettlement = RestoreSessionMapping(session, prior)
                }
            })).ConfigureAwait(false)
        } catch (Exception) {
            let restored = restoredOnSettlement ?? RestoreSessionMapping(session, prior)
            session.MarkDisconnected()
            if !restored { prior?.MarkDisconnected(drainDetached: true) }
            rethrow
        }
        prior?.MarkDisconnected(drainDetached: true)
        return session
    }

    private func StoreCreation(session GalaxySession, reply JsonElement, expectedGeneration int64) {
        let created = reply.Deserialize(RpcJsonContext.Default.SessionCreateResult)
        if created == nil || string.IsNullOrEmpty(created.SessionId) {
            throw GalaxyProtocolException("The session.create response is missing sessionId.")
        }
        if !string.Equals(session.Id, created.SessionId, StringComparison.Ordinal) {
            throw GalaxyProtocolException("The session.create response returned a different sessionId.")
        }
        lock gate {
            let _ = InitializationRpc(expectedGeneration)
            session.StoreCreation(created)
        }
    }

    private func InitializationRpc(expectedGeneration int64) SdkRpcRequests {
        if generation != expectedGeneration || stopping != nil || losing || activeEpoch == 0 ||
            state != GalaxyClientState.Connected {
            throw SdkErrorMessages.InitializationInterrupted()
        }
        return connected!!.Rpc
    }

    private func RestoreSessionMapping(session GalaxySession, prior GalaxySession?) bool {
        lock gate {
            if sessions.TryGetValue(session.Id, out let current) && Object.ReferenceEquals(current, session) {
                if prior != nil && !prior.RoutingClosed && activeEpoch != 0 {
                    sessions[session.Id] = prior
                    return true
                } else {
                    let _ = sessions.Remove(session.Id)
                }
            }
        }
        return false
    }

    public func GetStatusAsync(cancellationToken CancellationToken = default(CancellationToken)) Task[StatusGetResult] ->
        CallServerQueryAsync("status.get", JsonSerializer.SerializeToElement(StatusGetParams(), RpcJsonContext.Default.StatusGetParams),
            RpcJsonContext.Default.StatusGetResult, cancellationToken)

    public func ListModelsAsync(cancellationToken CancellationToken = default(CancellationToken)) Task[ModelsListResult] {
        var rpc SdkRpcRequests
        var models SdkModelsList
        lock gate {
            rpc = ActiveRpc(nil)
            models = connected!!.Models
        }
        return models.ReadAsync(rpc, configuration.Options.OnListModels, cancellationToken)
    }

    private async func CallServerQueryAsync[T class](method string, parameters JsonElement, type JsonTypeInfo[T],
                                                     token CancellationToken) Task[T] {
        let reply = await CallAsync(method, parameters, token).ConfigureAwait(false)
        return reply.Deserialize(type) ?? throw GalaxyProtocolException("The $method response was null.")
    }
}
