package Galaxy.Sdk

import Galaxy.Contracts
import Microsoft.Extensions.Logging
import System
import System.Collections.Generic
import System.Linq
import System.Net.Sockets
import System.Runtime.ExceptionServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public enum GalaxyClientState { Disconnected, Connecting, Connected, Recovering, Error }

public partial class GalaxyClient : IAsyncDisposable {
    private let configuration ClientConfiguration
    private let identity ClientIdentity?
    private let clock TimeProvider
    private let recoverySupervisor IGalaxyRecoverySupervisor?
    private let logger ILogger?
    private let sessionEventLog SdkSessionEventLog?
    private let spawn Func[ISdkStdioChild]?
    private let spawnTcp Func[string, ISdkStdioChild]
    private let connectTcp Func[Socket, string, int32, Task]
    private let notify Action[string, JsonElement?]?
    private let observeSessionEvent Action[JsonElement]?
    private let stderrEcho Func[ReadOnlyMemory[uint8], CancellationToken, ValueTask]?
    private let beforeReadiness Action?
    private let beforeStdioSpawn Action?
    private let afterConnectResponse Action?
    private let beforeStopCommit Func[Task]?
    private let beforeRecordWriteLoss Action?
    private let registrations IReadOnlyList[SdkConnectionRegistration]
    private let gate object = Object()
    private let recoveryGate object = Object()
    private let sessions Dictionary[string, GalaxySession] = Dictionary[string, GalaxySession](StringComparer.Ordinal)
    private var state GalaxyClientState
    private var generation int64
    private var epoch int64
    private var activeEpoch int64
    private var detachEventEpoch int64
    private var lifetime CancellationTokenSource?
    private var starting SdkStartAttempt?
    private var stopping SdkStopAttempt?
    private var connected SdkClientConnection?
    private var retained SdkClientConnection?
    private var losing bool
    internal prop TransportError Exception? { get { lock gate { return transportError } } }
    private var transportError Exception?
    private var metadata SdkHandshakeResult?
    private var loggedDigestMismatch int32

    shared {
        private let digestMismatch Action[ILogger, string, string, Exception?] = LoggerMessage.Define[string, string](
            LogLevel.Information, EventId(4, "SdkContractDigestMismatch"),
            "The runtime contract digest {RuntimeDigest} differs from the SDK contract digest {SdkDigest}.")
    }

    public prop Connection RuntimeConnection -> configuration.Connection
    public prop State GalaxyClientState { get { lock gate { return state } } }
    public prop RuntimeConfiguration RuntimeConfiguration? { get { lock gate { return metadata?.Configuration } } }
    public prop Features IReadOnlyList[string] { get { lock gate { return metadata?.Features ?? Array.Empty[string]() } } }
    public prop ContractDigest string? { get { lock gate { return metadata?.Digest } } }

    internal prop Configuration ClientConfiguration -> configuration
    internal prop Identity ClientIdentity? -> identity
    internal prop Clock TimeProvider -> clock
    internal prop RecoverySupervisor IGalaxyRecoverySupervisor? -> recoverySupervisor
    internal prop ActiveConnection SdkClientConnection? { get { lock gate { return connected } } }

    internal func SpawnStdio(logger ILogger? = nil) SdkStdioChild ->
        SdkStdioLaunch.Spawn(configuration, logger, beforeStdioSpawn: beforeStdioSpawn)

    public convenience init(options GalaxyClientOptions) { init(options, TimeProvider.System) }

    public convenience init(options GalaxyClientOptions, logger ILogger) { init(options, TimeProvider.System, logger: logger) }

    internal init(options GalaxyClientOptions, clock TimeProvider, recoverySupervisor IGalaxyRecoverySupervisor? = nil,
                  logger ILogger? = nil, spawn Func[ISdkStdioChild]? = nil,
                  notify Action[string, JsonElement?]? = nil,
                  registrations IReadOnlyList[SdkConnectionRegistration]? = nil,
                  stderrEcho Func[ReadOnlyMemory[uint8], CancellationToken, ValueTask]? = nil,
                  beforeReadiness Action? = nil, spawnTcp Func[string, ISdkStdioChild]? = nil,
                  connectTcp Func[Socket, string, int32, Task]? = nil,
                  beforeStdioSpawn Action? = nil, afterConnectResponse Action? = nil,
                  beforeStopCommit Func[Task]? = nil, beforeRecordWriteLoss Action? = nil,
                  observeSessionEvent Action[JsonElement]? = nil) {
        configuration = ClientConfiguration.Validate(options)
        identity = ClientIdentity.FromOptions(configuration.Options)
        this.clock = clock ?? throw ArgumentNullException("clock")
        this.recoverySupervisor = recoverySupervisor
        this.logger = logger
        sessionEventLog = if logger != nil { SdkSessionEventLog(logger) } else { nil }
        this.spawn = spawn
        this.spawnTcp = spawnTcp ?? (token -> SdkStdioLaunch.Spawn(configuration, logger, tcpToken: token))
        this.connectTcp = connectTcp ?? SdkTcpSocket.Connect
        this.notify = notify
        this.observeSessionEvent = observeSessionEvent
        this.stderrEcho = stderrEcho
        this.beforeReadiness = beforeReadiness
        this.beforeStdioSpawn = beforeStdioSpawn
        this.afterConnectResponse = afterConnectResponse
        this.beforeStopCommit = beforeStopCommit
        this.beforeRecordWriteLoss = beforeRecordWriteLoss
        this.registrations = registrations ?? Array.Empty[SdkConnectionRegistration]()
        Rpc = ServerRpcProxy(SdkContractTransport(CallContractAsync))
    }

    public func StartAsync(cancellationToken CancellationToken = default(CancellationToken)) Task {
        return StartAsync(cancellationToken, out let _)
    }

    private func StartAsync(cancellationToken CancellationToken,
                            out initialization (int64, CancellationToken)) Task {
        var attempt SdkStartAttempt
        lock gate {
            initialization = (generation, lifetime?.Token ?? CancellationToken.None)
            if stopping != nil { return Task.FromException(SdkErrorMessages.InitializationInterrupted()) }
            if let existing = starting { return WaitForCaller(existing.Completion.Task, cancellationToken) }
            if cancellationToken.IsCancellationRequested { return Task.FromCanceled(cancellationToken) }
            if state == GalaxyClientState.Connected {
                return !losing && activeEpoch != 0 ? Task.FromResult(true) : Task.FromException(SdkErrorMessages.InitializationInterrupted())
            }
            if retained?.HasLiveChild == true { return Task.FromException(SdkErrorMessages.PreviousRuntimeStillOwned()) }
            if state != GalaxyClientState.Disconnected {
                return Task.FromException(InvalidOperationException("The SDK client cannot start in state $state."))
            }
            retained = nil
            generation += 1
            epoch += 1
            activeEpoch = epoch
            let source = CancellationTokenSource()
            lifetime = source
            initialization = (generation, source.Token)
            attempt = SdkStartAttempt(epoch, source)
            starting = attempt
            state = GalaxyClientState.Connecting
        }
        attempt.Worker = StartCoreAsync(attempt)
        return WaitForCaller(attempt.Completion.Task, cancellationToken)
    }

    internal func EnsureConnectedAsync(token CancellationToken) Task -> StartAsync(token)

    internal func CaptureInitialization() (int64, CancellationToken) {
        lock gate {
            if stopping != nil { throw SdkErrorMessages.InitializationInterrupted() }
            return (generation, lifetime?.Token ?? CancellationToken.None)
        }
    }

    private async func StartCoreAsync(attempt SdkStartAttempt) Task {
        let failure = await SdkClientConnection.CaptureFailureAsync(StartConnectionAsync(attempt))
            .ConfigureAwait(false)
        if failure != nil {
            await FailStartAsync(attempt, attempt.Candidate, failure.SourceException).ConfigureAwait(false)
        } else {
            StartMonitor(attempt.Candidate!!, attempt)
        }
    }

    private func CreateConnection(effectiveToken string?) SdkClientConnection {
        let child = switch Connection.Kind {
            case RuntimeConnectionKind.Stdio: spawn?.Invoke() ?? SpawnStdio(logger)
            case RuntimeConnectionKind.Tcp: spawnTcp.Invoke(effectiveToken!!)
            default: nil
        }
        try {
            return SdkClientConnection(child, Connection.Kind, clock, logger, stderrEcho,
                Connection.Kind == RuntimeConnectionKind.Tcp ? effectiveToken : nil)
        } catch (failure Exception) {
            if child is SdkStdioChild stdio {
                if let stopError = stdio.DisposeAfterFailedStart() {
                    throw SdkErrorMessages.CannotStart(SdkStdioRollbackException(failure, stopError, stdio))
                }
            } else { child?.Dispose() }
            rethrow
        }
    }

    private async func StartConnectionAsync(attempt SdkStartAttempt) Task {
        let token = attempt.Lifetime.Token
        token.ThrowIfCancellationRequested()
        let effectiveToken = Connection.Kind == RuntimeConnectionKind.Tcp ?
            Connection.ConnectionToken ?? Guid.NewGuid().ToString() : Connection.ConnectionToken
        let candidate = CreateConnection(effectiveToken)
        attempt.Candidate = candidate
        if Connection.Kind != RuntimeConnectionKind.Stdio {
            await candidate.OpenTcpAsync(configuration.ExternalAddress, configuration.BindHost, connectTcp, token).ConfigureAwait(false)
        }
        candidate.AttachRpc(Connection.Framing, logger,
            (method, parameters) -> ResolveCallback(attempt.Epoch, method, parameters),
            (method, parameters) -> Notify(attempt.Epoch, method, parameters),
            error -> RecordWriteLoss(attempt.Epoch, error), sessionInitialization)
        let reply = await candidate.StartupCallAsync("connect",
            SdkHandshake.ConnectParameters(effectiveToken, identity, configuration.Options.Experimental), token,
            handshake: true).ConfigureAwait(false)
        afterConnectResponse?.Invoke()
        let negotiated = SdkHandshake.Read(reply)
        candidate.Rpc.EnableWrappedResponseSchema(negotiated.Features)
        candidate.Rpc.EnableServerSendAndWait(negotiated.Features)
        await RegisterAsync(candidate, negotiated.Features, token).ConfigureAwait(false)
        await candidate.CheckStartupAsync(token).ConfigureAwait(false)
        QueueDigestMismatch(negotiated.Digest)
        beforeReadiness?.Invoke()
        if !PublishConnection(candidate, negotiated, attempt) {
            await candidate.CheckStartupAsync(token).ConfigureAwait(false)
            throw SdkErrorMessages.StartupClosed()
        }
    }

    private async func RegisterAsync(candidate SdkClientConnection, features IReadOnlyList[string], token CancellationToken) Task {
        for var i = 0; i < registrations.Count; i++ {
            let registration = registrations[i]
            RequireFeature(features, registration.Feature)
            let _ = await TranslateOptionalCallAsync(
                candidate.StartupCallAsync(registration.Method, registration.Parameters, token), registration.Feature).ConfigureAwait(false)
        }
    }

    private func PublishConnection(candidate SdkClientConnection, negotiated SdkHandshakeResult, attempt SdkStartAttempt) bool {
        lock gate {
            if stopping != nil { throw SdkErrorMessages.InitializationInterrupted() }
            if candidate.StartupInterrupted { return false }
            candidate.CompleteStartup()
            connected = candidate
            retained = candidate
            metadata = negotiated
            state = GalaxyClientState.Connected
            starting = nil
            let _ = attempt.Completion.TrySetResult(true)
            return true
        }
    }

    private async func FailStartAsync(attempt SdkStartAttempt, candidate SdkClientConnection?, error Exception) Task {
        lock gate { activeEpoch = 0 }
        CancelLifetime(attempt.Lifetime)
        var owned = candidate
        if candidate != nil {
            attempt.CleanupErrors = await candidate.ClaimStop().Completion.ConfigureAwait(false)
        } else if error.InnerException is SdkStdioRollbackException rollback {
            attempt.CleanupErrors = []Exception{rollback.StopFailure}
            owned = SdkClientConnection(rollback.Child, clock)
        }
        lock gate {
            if owned?.HasLiveChild == true { retained = owned }
            starting = nil
            state = GalaxyClientState.Error
            let _ = attempt.Completion.TrySetException(stopping == nil ? error : SdkErrorMessages.InitializationInterrupted())
        }
    }

    private func StartMonitor(candidate SdkClientConnection, attempt SdkStartAttempt) {
        attempt.Monitor = MonitorConnectionAsync(candidate, attempt)
    }

    private async func ReadLossAsync(candidate SdkClientConnection) Task[Exception?] {
        let termination = candidate.Rpc.Termination
        let ended = await Task.WhenAny(termination, candidate.Exit).ConfigureAwait(false)
        if Object.ReferenceEquals(ended, termination) { return await termination.ConfigureAwait(false) }
        let failure = await SdkClientConnection.CaptureFailureAsync(candidate.Exit).ConfigureAwait(false)
        return failure?.SourceException
    }

    private func RecordWriteLoss(sourceEpoch int64, cause Exception) {
        beforeRecordWriteLoss?.Invoke()
        lock gate {
            if epoch != sourceEpoch || (connected == nil && starting == nil) { return }
            if stopping != nil && Connection.Kind != RuntimeConnectionKind.Stdio && SdkTcpSocket.IsPeerReset(cause) { return }
            transportError = cause
            if let stop = stopping { stop.WriteLoss = cause }
            if connected != nil { state = GalaxyClientState.Error }
        }
    }

    private func BeginLoss(attempt SdkStartAttempt) bool {
        lock gate {
            if stopping != nil || activeEpoch != attempt.Epoch { return false }
            connected?.Rpc.InvalidateLifecycleWrites()
            losing = true
            return true
        }
    }

    private func BeginLossTeardown(candidate SdkClientConnection, attempt SdkStartAttempt) SdkLossTeardown? {
        lock gate {
            if stopping != nil || activeEpoch != attempt.Epoch { return nil }
            activeEpoch = 0
            let draining = sessions.Values.ToArray()
            for session in draining { session.SealDispatch() }
            return SdkLossTeardown(draining, candidate.ClaimStop())
        }
    }

    private async func MonitorConnectionAsync(candidate SdkClientConnection, attempt SdkStartAttempt) Task {
        let cause = await ReadLossAsync(candidate).ConfigureAwait(false)
        if !BeginLoss(attempt) { return }
        CancelLifetime(attempt.Lifetime)
        if candidate.HasExited { await candidate.DrainOutputAtExitAsync().ConfigureAwait(false) }
        guard let teardown = BeginLossTeardown(candidate, attempt) else { return }
        let _ = await candidate.Rpc.Termination.ConfigureAwait(false)
        await DrainSessionsAsync(teardown.Sessions).ConfigureAwait(false)
        let errors = await teardown.Stop.Completion.ConfigureAwait(false)
        PublishLoss(candidate, attempt, cause ?? errors.FirstOrDefault())
    }

    private async func DrainSessionsAsync(sessions []GalaxySession) Task {
        if sessions.Length == 0 { return }
        let _ = await SdkClientConnection.CaptureFailureAsync(WaitForDispatchAsync(sessions)).ConfigureAwait(false)
        for session in sessions { session.MarkDisconnected() }
    }

    private func WaitForDispatchAsync(sessions []GalaxySession) Task ->
        LimitSessionDrain(Task.WhenAll(sessions.Select(session -> session.DispatchStopped)))

    private func LimitSessionDrain(work Task) Task ->
        work.WaitAsync(TimeSpan.FromMilliseconds(SdkTimeouts.SessionDispatchDrainMilliseconds), clock)

    private data class SdkLossTeardown(Sessions []GalaxySession, Stop SdkConnectionStop) { }

    private func PublishLoss(candidate SdkClientConnection, attempt SdkStartAttempt, cause Exception?) {
        let supervisor = recoverySupervisor
        lock gate {
            if stopping != nil || !Object.ReferenceEquals(connected, candidate) { return }
            // Native exit can win the wait before a claimed write failure publishes termination.
            transportError ??= candidate.Rpc.ClosedError as SdkTransportWriteException
            connected = nil
            sessions.Clear()
            if !candidate.HasLiveChild { retained = nil }
            activeEpoch = 0
            losing = false
            state = retained != nil || transportError != nil ? GalaxyClientState.Error :
                supervisor != nil ? GalaxyClientState.Recovering :
                (cause == nil ? GalaxyClientState.Disconnected : GalaxyClientState.Error)
        }
        if supervisor != nil {
            lock recoveryGate {
                lock gate {
                    if stopping != nil || epoch != attempt.Epoch || state != GalaxyClientState.Recovering { return }
                }
                try { supervisor.OnUnexpectedConnectionLoss(candidate.DescribeLoss(cause)) }
                catch (Exception) { }
            }
        }
    }

    public async func ForceStopAsync(cancellationToken CancellationToken = default(CancellationToken)) Task {
        let stop = BeginStop(false).Completion.Task
        let errors = await (cancellationToken.CanBeCanceled ?
            stop.WaitAsync(Timeout.InfiniteTimeSpan, clock, cancellationToken) : stop).ConfigureAwait(false)
        if errors.Count != 0 { ExceptionDispatchInfo.Capture(errors[0]).Throw() }
    }

    public func StopAsync() Task[IReadOnlyList[Exception]] -> BeginStop(true).Completion.Task

    public async func DisposeAsync() ValueTask {
        let _ = await StopAsync().ConfigureAwait(false)
    }

    private func BeginStop(graceful bool) SdkStopAttempt {
        var stop SdkStopAttempt
        var connection SdkClientConnection? = nil
        var connectionStop SdkConnectionStop? = nil
        var attempt SdkStartAttempt? = nil
        var source CancellationTokenSource? = nil
        var ownsTeardown = false
        var signalEscalation = false
        lock gate {
            if let existing = stopping { stop = existing }
            else {
                stop = SdkStopAttempt(graceful)
                connected?.Rpc.InvalidateLifecycleWrites()
                stopping = stop
                if graceful { detachEventEpoch = activeEpoch }
                activeEpoch = 0
                source = lifetime
                connection = retained
                connectionStop = connection?.ActiveStop()
                attempt = starting
                ownsTeardown = true
            }
            if !graceful && stop.Escalation != nil {
                detachEventEpoch = 0
                signalEscalation = stop.Escalation.Request()
            }
        }
        if signalEscalation { CancelLifetime(stop.Escalation!!.Signal) }
        if ownsTeardown { stop.Worker = StopCoreAsync(stop, connection, connectionStop, attempt, source) }
        return stop
    }

    private async func StopCoreAsync(stop SdkStopAttempt, connection SdkClientConnection?,
                                    connectionStop SdkConnectionStop?, attempt SdkStartAttempt?,
                                    source CancellationTokenSource?) Task {
        let errors = List[Exception]()
        let graceful = stop.StartedGracefully
        let escalation = stop.Escalation
        CancelLifetime(source)
        let recoveryFailure = CancelRecovery()
        if recoveryFailure != nil && (graceful || connection == nil) { errors.Add(recoveryFailure) }
        var disconnected []GalaxySession
        lock gate { disconnected = sessions.Values.ToArray() }
        let sessions = disconnected.Select(session -> session.StopSession).ToArray()
        if graceful && escalation?.Requested != true {
            let detachErrors = await SdkSessionShutdown.DetachAsync(sessions, clock,
                () -> connection?.RpcClosed != false, escalation?.Token ?? CancellationToken.None).ConfigureAwait(false)
            errors.AddRange(detachErrors)
        }
        lock gate {
            detachEventEpoch = 0
            this.sessions.Clear()
        }
        for session in sessions {
            try { session.MarkDisconnected() }
            catch (error Exception) { errors.Add(error) }
        }
        // Only a published connection can perform graceful teardown.
        if connection != nil {
            let teardown = connectionStop ?? connection.ClaimStop(graceful, escalation)
            errors.AddRange(await teardown.Completion.ConfigureAwait(false))
            if !graceful && recoveryFailure != nil { errors.Add(recoveryFailure) }
        }
        if attempt != nil {
            let _ = await SdkClientConnection.CaptureFailureAsync(attempt.Completion.Task).ConfigureAwait(false)
            errors.AddRange(attempt.CleanupErrors)
        }
        if beforeStopCommit != nil { await beforeStopCommit.Invoke().ConfigureAwait(false) }
        if let late = TryCompleteStop(stop, errors, checkEscalation: connection != nil && connectionStop == nil) {
            await late.HardTerminateChildAsync(errors).ConfigureAwait(false)
            let _ = TryCompleteStop(stop, errors, checkEscalation: false)
        }
    }

    private func CancelRecovery() Exception? {
        if recoverySupervisor != nil {
            lock recoveryGate {
                try { recoverySupervisor.CancelRecovery() }
                catch (error Exception) { return error }
            }
        }
        return nil
    }

    private func TryCompleteStop(stop SdkStopAttempt, errors List[Exception], checkEscalation bool) SdkClientConnection? {
        lock gate {
            let childStillLive = retained?.HasLiveChild == true
            // Claim any force request that arrived after the connection finished its graceful work.
            if checkEscalation && childStillLive && stop.Escalation?.TryClaim() == true { return retained }
            if let loss = stop.WriteLoss {
                if !errors.Any(error -> Object.ReferenceEquals(error, loss)) { errors.Add(loss) }
            }
            connected = nil
            if !childStillLive { retained = nil }
            metadata = nil
            lifetime = nil
            transportError = nil
            losing = false
            state = GalaxyClientState.Disconnected
            stopping = nil
            let _ = stop.Completion.TrySetResult(errors.AsReadOnly())
            return nil
        }
    }

    public async func PingAsync(message string? = nil, cancellationToken CancellationToken = default(CancellationToken)) Task[PingResult] {
        let reply = await CallAsync("ping", message == nil ? nil : SdkHandshake.PingParameters(message), cancellationToken)
            .ConfigureAwait(false)
        return reply.Deserialize(SdkHandshakeJsonContext.Default.PingResult) ?? throw GalaxyProtocolException("The ping response was null.")
    }

    // Ends a replay test (16 §12.5.2). A runtime without `--replay` fails locally with FeatureUnavailableException.
    public async func FinishReplayAsync(cancellationToken CancellationToken = default(CancellationToken)) Task[ReplayFinishResult] {
        let parameters = JsonSerializer.SerializeToElement(ReplayFinishParams(), RpcJsonContext.Default.ReplayFinishParams)
        let reply = await CallFeatureAsync("replay", "replay.finish", parameters, cancellationToken).ConfigureAwait(false)
        return reply.Deserialize(RpcJsonContext.Default.ReplayFinishResult) ??
            throw GalaxyProtocolException("The replay.finish response was null.")
    }

    public func CallAsync(method string, parameters JsonElement? = nil,
                          cancellationToken CancellationToken = default(CancellationToken)) Task[JsonElement] ->
        DispatchAsync(method, parameters, nil, cancellationToken)

    private func CallContractAsync(method string, parameters JsonElement?, feature string?, token CancellationToken) Task[JsonElement] {
        let call = DispatchAsync(method, parameters, feature, token)
        return feature == nil ? call : TranslateOptionalCallAsync(call, feature)
    }

    private func DispatchAsync(method string, parameters JsonElement?, feature string?, token CancellationToken) Task[JsonElement] {
        if method is "session.create" or "session.resume" or "session.delete" {
            if let id = SdkJsonMembers.ReadSessionId(parameters) {
                var rpc SdkRpcRequests
                var capturedGeneration int64
                var connectionToken CancellationToken
                lock gate {
                    rpc = ActiveRpc(feature)
                    capturedGeneration = generation
                    connectionToken = lifetime!!.Token
                }
                return CallRawLifecycleAsync(method, id, parameters!!.Clone(), token,
                    rpc, capturedGeneration, connectionToken)
            }
        }
        return ActiveRpc(feature).CallAsync(method, parameters, token)
    }

    private async func CallRawLifecycleAsync(method string, id string, parameters JsonElement, token CancellationToken,
                                             rpc SdkRpcRequests, capturedGeneration int64,
                                             connectionToken CancellationToken) Task[JsonElement] {
        using let signal = CancellationTokenSource.CreateLinkedTokenSource(token, connectionToken)
        try {
            return await sessionInitialization.RunAsync(id, signal.Token, holdSlot -> {
                lock gate {
                    if !Object.ReferenceEquals(rpc, InitializationRpc(capturedGeneration)) {
                        throw SdkErrorMessages.InitializationInterrupted()
                    }
                    return rpc.CallLifecycleAsync(method, parameters, token, holdSlot)
                }
            }).ConfigureAwait(false)
        } catch (OperationCanceledException) {
            token.ThrowIfCancellationRequested()
            if connectionToken.IsCancellationRequested { throw SdkErrorMessages.InitializationInterrupted() }
            rethrow
        }
    }

    internal async func CallFeatureAsync(feature string, method string, parameters JsonElement? = nil,
                                         token CancellationToken = default(CancellationToken),
                                         timeoutMilliseconds int32 = SdkTimeouts.SendAndWaitMilliseconds) Task[JsonElement] ->
        await TranslateOptionalCallAsync(ActiveRpc(feature).CallAsync(method, parameters, token, timeoutMilliseconds), feature)
            .ConfigureAwait(false)

    private func FeatureCall() Func[string, string, JsonElement?, int32, CancellationToken, Task[JsonElement]] ->
        (feature, method, parameters, timeout, token) -> CallFeatureAsync(feature, method, parameters, token, timeout)

    private async func TranslateOptionalCallAsync(call Task[JsonElement], feature string) Task[JsonElement] {
        let failure = await SdkClientConnection.CaptureFailureAsync(call).ConfigureAwait(false)
        if let error = failure?.SourceException as GalaxyRpcException {
            if error.Code == -32601 { throw FeatureUnavailableException(feature) }
        }
        failure?.Throw()
        return await call.ConfigureAwait(false)
    }

    internal func ActiveRpc(feature string?) SdkRpcRequests {
        lock gate {
            if stopping != nil || losing || activeEpoch == 0 || state != GalaxyClientState.Connected {
                throw InvalidOperationException("The SDK client is not connected.")
            }
            if feature != nil { RequireFeature(metadata!!.Features, feature) }
            return connected!!.Rpc
        }
    }

    private func ResolveCallback(sourceEpoch int64, method string, parameters JsonElement?) Func[CancellationToken, Task[JsonElement]]? {
        let routeScope = SdkCallbackRoutes.Scope(method)
        if routeScope == SdkCallbackScope.Unhandled || !IsCurrent(sourceEpoch) { return nil }
        if routeScope == SdkCallbackScope.ClientGlobal {
            let globalHandler = configuration.Options.OnInstallationConfirmation ??
                throw SdkCallbackRoutingError(SdkErrorMessages.RequestFailedWithoutDetails(method))
            return token -> globalHandler.Invoke(parameters, token)
        }
        let id = SdkJsonMembers.ReadSessionId(parameters) ?? throw SdkCallbackRoutes.MissingSessionId(method)
        var session GalaxySession?
        lock gate {
            if losing || activeEpoch != sourceEpoch { return nil }
            let _ = sessions.TryGetValue(id, out session)
        }
        if session == nil { throw SdkCallbackRoutes.UnknownSession(id) }
        let sessionHandler = session.OnUserInputRequest ?? throw SdkCallbackRoutes.MissingUserInputHandler()
        return token -> sessionHandler.Invoke(parameters, token)
    }

    internal func Notify(sourceEpoch int64, method string, parameters JsonElement?) {
        lock gate {
            // The internal notification sink enqueues; it never runs application handlers.
            if sourceEpoch == 0 { return }
            if method == "session.event" {
                if activeEpoch != sourceEpoch && detachEventEpoch != sourceEpoch { return }
                if let payload = parameters {
                    RouteSessionEvent(payload)
                    observeSessionEvent?.Invoke(payload)
                }
                return
            }
            if activeEpoch != sourceEpoch { return }
            if method == "session.lifecycle" { RouteLifecycleLocked(parameters) }
            notify?.Invoke(method, parameters)
        }
    }

    internal func RegisterSession(id string, detach Func[CancellationToken, Task]? = nil) GalaxySession {
        lock gate {
            let rpc = ActiveRpc(nil)
            if sessions.ContainsKey(id) { throw InvalidOperationException("The SDK session is already registered.") }
            let session = GalaxySession(id, sessionEventLog, detach, rpc: rpc, callFeature: FeatureCall(),
                release: ReleaseSession, initialization: sessionInitialization)
            sessions.Add(id, session)
            return session
        }
    }

    private func RouteSessionEvent(payload JsonElement) {
        guard let rawId = SdkJsonMembers.FindLast(payload, "sessionId") else { return }
        if rawId.ValueKind != JsonValueKind.String { return }
        try {
            guard let id = rawId.GetString() else { return }
            if !sessions.TryGetValue(id, out let session) { return }
            guard let rawEvent = SdkJsonMembers.FindLast(payload, "event") else { return }
            if let event = rawEvent.Deserialize(SessionEventsJsonContext.Default.SessionEvent) { session.Enqueue(event) }
        } catch (JsonException) {
        } catch (InvalidOperationException) { }
    }

    private func IsCurrent(sourceEpoch int64) bool {
        lock gate { return !losing && activeEpoch == sourceEpoch && sourceEpoch != 0 }
    }

    private func QueueDigestMismatch(digest string?) {
        if let sink = logger, let actual = digest {
            if actual != SdkContractInfo.ContractDigest && Interlocked.Exchange(ref loggedDigestMismatch, 1) == 0 {
                let _ = ThreadPool.UnsafeQueueUserWorkItem(_ -> {
                    try { digestMismatch.Invoke(sink, actual, SdkContractInfo.ContractDigest, nil) }
                    catch (Exception) { }
                }, nil)
            }
        }
    }

    private func WaitForCaller(task Task, token CancellationToken) Task ->
        token.CanBeCanceled ? task.WaitAsync(Timeout.InfiniteTimeSpan, clock, token) : task

    private func RequireFeature(features IReadOnlyList[string], feature string) {
        if !features.Contains(feature, StringComparer.Ordinal) { throw FeatureUnavailableException(feature) }
    }

    private func CancelLifetime(source CancellationTokenSource?) {
        try { source?.Cancel() }
        catch (AggregateException) { }
    }
}

internal class SdkStartAttempt {
    internal let Epoch int64
    internal let Lifetime CancellationTokenSource
    internal let Completion TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    internal prop Worker Task?
    internal prop Monitor Task?
    internal prop Candidate SdkClientConnection?
    internal var CleanupErrors IReadOnlyList[Exception] = Array.Empty[Exception]()

    internal init(epoch int64, lifetime CancellationTokenSource) {
        Epoch = epoch
        Lifetime = lifetime
    }

    internal class SdkStopAttempt {
        internal let StartedGracefully bool
        internal let Escalation SdkStopEscalation?
        internal prop WriteLoss Exception?
        internal let Completion TaskCompletionSource[IReadOnlyList[Exception]] =
            TaskCompletionSource[IReadOnlyList[Exception]](TaskCreationOptions.RunContinuationsAsynchronously)
        internal prop Worker Task?

        internal init(graceful bool) {
            StartedGracefully = graceful
            Escalation = graceful ? SdkStopEscalation() : nil
        }
    }
}
