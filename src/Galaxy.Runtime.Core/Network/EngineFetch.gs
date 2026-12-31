package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Net
import System.Net.Http
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal enum FetchRedirect { Follow, SameOrigin, Manual, Error, RejectCrossOrigin }
internal enum FetchOwnerKind { None, Connection, Session, Runtime }
internal data class FetchOwner(Kind FetchOwnerKind, Connection ConnectionScope? = nil, Session SessionScope? = nil)
internal sealed class FetchHeader(name string, value string) {
    internal let Name string = name
    internal let Value string = value

    public override func ToString() string -> "$Name: <redacted>"
}

internal sealed class FetchRequest(url Uri) {
    internal let Url Uri = url
    internal var Method HttpMethod = HttpMethod.Get
    internal var Headers []FetchHeader = Array.Empty[FetchHeader]()
    internal prop Body ReadOnlyMemory[uint8]?
    internal var Redirect FetchRedirect = FetchRedirect.Follow
    internal prop AllowCrossOriginBodyReplay bool
    internal prop TimeoutMs int32?
    internal prop HeadersTimeoutOnly bool
    internal prop NetworkingId string?
    internal var ReadTimeoutMs int32 = 700000
    internal prop BodyLimitBytes int64?
    internal prop Decompress bool
    internal prop DisableConnectionReuse bool
    internal prop TrackUpload bool
    internal prop ProxyEnv FetchProxyEnvironment?
    internal prop ProxyPolicy ProxyMode?
    internal var PinnedAddresses []IPAddress = Array.Empty[IPAddress]()
    internal prop AllowLocalhost bool
    internal prop Registration FetchCancellation.Registration?
    internal prop Dispatch RequestWriteMarker?
    internal prop DispatchState ModelDispatchState?
    internal prop ObserveHop Action[Uri]?
    internal var Owner FetchOwner = FetchOwner(FetchOwnerKind.None)
}

internal data class FetchResponse(Url Uri, Status int32, StatusText string, Headers []FetchHeader, Body []uint8)

internal sealed class EngineFetch : IDisposable, IAsyncDisposable {
    internal let Admission NetworkAdmission
    private let clock TimeProvider
    internal prop Clock TimeProvider -> clock
    private let proxyMode ProxyMode
    private let replay bool
    private let replayEnabled bool
    private let replayProxy ModelReplayProxy?
    internal let ReplayRun ModelReplayRun?
    private let credentialCommand ProviderCredentialCommand?
    private let proxyEnvironment FetchProxyEnvironment
    private let readEnvironment Func[string, string?]
    private let captureProviderProxy Func[FetchProxyEnvironment]
    private let trust FetchTrustRoots
    private let proxyResolver Func[FetchProxyContext, CancellationToken, ValueTask[FetchProxyRoute?]]?
    private let dialer FetchDialer
    private let customClient bool
    internal var BeforeCustomResponseAwaitForTest Action? = nil
    private let pool FetchClientPool
    private let pending FetchCancellation = FetchCancellation()
    private let gate object = Object()
    private let redaction RedactionFilter?
    private let proxySecrets Dictionary[string, IDisposable] = Dictionary[string, IDisposable](StringComparer.Ordinal)
    private let stopping CancellationTokenSource = CancellationTokenSource()
    private let shutdown CancellationToken
    private let signalShutdown Func[CancellationTokenSource, Task]
    private let activeSends HashSet[ActiveSend] = HashSet[ActiveSend]()
    private let activeResponses HashSet[FetchStream] = HashSet[FetchStream]()
    private let closing TaskCompletionSource[Task] = TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
    internal let ThinkingControls ChatThinkingControlSupport = ChatThinkingControlSupport()

    private sealed class ActiveSend {
        internal let Cancellation CancellationTokenSource = CancellationTokenSource()
        internal let Cleaned TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    }

    internal init(launch LaunchConfiguration, clock TimeProvider, read Func[string, string?], warn Action[string],
                  resolve Func[string, CancellationToken, Task[[]IPAddress]]? = nil,
                  dial Func[[]IPAddress, int32, CancellationToken, ValueTask[Stream]]? = nil,
                  proxyResolver Func[FetchProxyContext, CancellationToken, ValueTask[FetchProxyRoute?]]? = nil,
                  captureProviderProxy Func[FetchProxyEnvironment]? = nil,
                  buildClient Func[FetchClientKey, HttpMessageInvoker]? = nil, startupProxy FetchProxyEnvironment? = nil,
                  redaction RedactionFilter? = nil, credentialCommand ProviderCredentialCommand? = nil,
                  signalShutdown Func[CancellationTokenSource, Task]? = nil, replayFactory IModelReplayFactory? = nil) {
        Admission = NetworkAdmission(launch)
        this.clock = clock
        proxyMode = launch.ProxyMode
        replayEnabled = launch.ReplayRecordingPath != nil
        replay = replayEnabled && launch.ReplayMode == ReplayMode.Replay
        ReplayRun = if replayEnabled { ModelReplayRun(launch) } else { nil }
        replayProxy = if replay {
            ModelReplayProxy(replayFactory?.Create(launch, redaction ?? RedactionFilter(clock)), ReplayRun)
        } else { nil }
        this.credentialCommand = credentialCommand
        proxyEnvironment = startupProxy ?? FetchProxyEnvironment.Capture(read)
        readEnvironment = read
        this.captureProviderProxy = captureProviderProxy ?? (() -> startupProxy ?? FetchProxyEnvironment.Capture(read))
        this.proxyResolver = proxyResolver
        shutdown = stopping.Token
        this.signalShutdown = signalShutdown ?? (source -> source.CancelAsync())
        trust = FetchTrustRoots(read, warn)
        dialer = FetchDialer(Admission, trust, resolve, dial, shutdown)
        customClient = buildClient != nil
        pool = FetchClientPool(buildClient ?? dialer.Build)
        this.redaction = redaction
        ProxyCredentials.FromUrl(proxyEnvironment.HttpProxy)?.Register(RegisterProxySecret)
        ProxyCredentials.FromUrl(proxyEnvironment.HttpsProxy)?.Register(RegisterProxySecret)
    }

    public func Dispose() {
        let finishing = BeginClose()
        finishing.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> { let _ = finishing.Exception })
    }

    public func DisposeAsync() ValueTask -> ValueTask(BeginClose())

    private func BeginClose() Task {
        var sends []ActiveSend
        var responses []FetchStream
        var signaling Task
        lock gate {
            if shutdown.IsCancellationRequested { return closing.Task.Unwrap() }
            signaling = signalShutdown(stopping)
            sends = activeSends.ToArray()
            activeSends.Clear()
            responses = activeResponses.ToArray()
            activeResponses.Clear()
        }
        let finishing = FinishCloseAsync(sends, responses, signaling)
        closing.SetResult(finishing)
        return finishing
    }

    private async func FinishCloseAsync(sends []ActiveSend, responses []FetchStream, signaling Task) Task {
        try {
            await Task.WhenAll(sends.Select(StopSendAsync)
                .Concat(responses.Select(response -> response.CloseForShutdownAsync(signaling)))
                .Append(signaling).Append(ClosePool())).ConfigureAwait(false)
        } finally {
            lock gate {
                for lease in proxySecrets.Values { lease.Dispose() }
                proxySecrets.Clear()
            }
            stopping.Dispose()
        }
    }

    private async func StopSendAsync(send ActiveSend) Task {
        try { await signalShutdown(send.Cancellation).ConfigureAwait(false) }
        finally {
            await send.Cleaned.Task.ConfigureAwait(false)
            send.Cancellation.Dispose()
        }
    }

    private func RegisterProxySecret(value string) {
        guard let filter = redaction else { return }
        lock gate {
            shutdown.ThrowIfCancellationRequested()
            if !proxySecrets.ContainsKey(value) { proxySecrets.Add(value, filter.Register(value)) }
        }
    }

    private func ClosePool() Task {
        try { pool.Dispose() }
        catch (error Exception) { return Task.FromException(error) }
        return Task.CompletedTask
    }

    private func Untrack(response FetchStream) {
        lock gate { let _ = activeResponses.Remove(response) }
    }

    internal prop ActiveResponseCount int32 {
        get { lock gate { return activeResponses.Count } }
    }

    internal func CancelAsync(requestId int64) Task -> pending.CancelAsync(requestId)

    internal func CancelAsync(cancellationId string) Task -> pending.CancelAsync(cancellationId)

    internal func Reserve(cancellationId string? = nil, owner ConnectionScope? = nil,
                          run CancellationTokenSource? = nil) FetchCancellation.Registration ->
        pending.Register(cancellationId: cancellationId, ownerToken: owner?.LifetimeToken ?? CancellationToken.None, run: run)

    internal func CreateProviderClient() ProviderHttpClient ->
        ProviderHttpClient(this, captureProviderProxy(), trust.Fingerprint, readEnvironment, credentialCommand, replay)

    internal func CreateProviderTurn(providers ProviderRegistry, key ProviderKey, selectionId string, behaviorId string,
                                    sessionModelId string, maxOutputTokens float64?,
                                    createConverter Func[string, IProviderConverter?], clientName string? = nil,
                                    userAgent ProviderUserAgent? = nil,
                                    toolConfigOverrides ImmutableDictionary[string, JsonElement]? = nil,
                                    runFlags FeatureFlagSnapshot? = nil) ProviderTurn {
        let provider = providers.Resolve(key)
        let model = provider.Configuration.PlanModel(provider.Key.Id, selectionId, behaviorId, sessionModelId)
        return CreateProviderTurn(providers, provider, model, maxOutputTokens, createConverter, clientName,
            userAgent, toolConfigOverrides, runFlags)
    }

    internal func CreateProviderTurn(providers ProviderRegistry, selection ModelSelectionResult,
                                    createConverter Func[string, IProviderConverter?], runFlags FeatureFlagSnapshot? = nil) ProviderTurn ->
        CreateProviderTurn(providers, providers.BindModel(selection.RequireIdentity()), createConverter, runFlags)

    internal func CreateProviderTurn(providers ProviderRegistry, model ModelIdentity,
                                    createConverter Func[string, IProviderConverter?], runFlags FeatureFlagSnapshot? = nil,
                                    live LiveProviderOptions? = nil) ProviderTurn {
        let key = model.Provider ?? throw ProviderHttpConfigurationException("The selected model has no bound provider.")
        return CreateProviderTurn(providers, providers.Resolve(key), model, nil, createConverter, nil, nil, nil, runFlags, live)
    }

    private func CreateProviderTurn(providers ProviderRegistry, provider ProviderInstance, model ModelIdentity,
                                   maxOutputTokens float64?, createConverter Func[string, IProviderConverter?],
                                   clientName string?, userAgent ProviderUserAgent?,
                                   toolConfigOverrides ImmutableDictionary[string, JsonElement]?, runFlags FeatureFlagSnapshot?,
                                   live LiveProviderOptions? = nil) ProviderTurn {
        let config = provider.Configuration
        if ReplayRun?.Finished == true { throw ModelReplayFailure.Miss() }
        if replayEnabled && !provider.UsesModelTransport {
            throw ModelReplayFailure.UnsupportedProvider(config.ProviderName ?? provider.Key.Id, ReplayRun)
        }
        let row = provider.FindRow(model)
        let capabilities = config.EffectiveCapabilities(row, live?.ModelCapabilities ?? default(JsonElement))
        let policy = config.ResolvePolicy(model.BehaviorId, toolConfigOverrides, row, runFlags, capabilities)
        let route = ProviderPlanning.Route(config.Binding, policy.Capabilities)
        let dispatcher = ProviderDispatcher.Require(config.Binding, route.ClientKind)
        let converter = route.RequireConverter(kind -> createConverter(kind) ??
            (if kind == ClientKind.Chat { ChatCompletionsConverter.ForModel(policy.Capabilities) } else { nil }))
        let requestedLimit = ProviderPlanning.OutputTokenLimit(maxOutputTokens)
        let policyLimit = if let cap = policy.Policy.MaxOutputTokens { float64(cap) } else { nil }
        let entry = providers.CatalogEntry(provider, model, row)
        let messages = route.ClientKind == ClientKind.Anthropic
        let (anthropicBudget, anthropicCap) = if messages {
            ModelPolicyCatalog.BuiltIn.AnthropicRequestLimits(model.BehaviorId, () -> config.ConfiguredOutputLimit(row))
        } else { (nil, nil) }
        let limit = if messages {
            requestedLimit ?? (if anthropicCap != nil { float64(anthropicCap) } else { nil })
        } else if !provider.Named { requestedLimit ?? policyLimit } else {
            let catalogLimit = if let cap = entry?.Capabilities?.Limits?.MaxOutputTokens { float64(cap) } else { nil }
            TightenOutputLimit(TightenOutputLimit(requestedLimit, catalogLimit), policyLimit)
        }
        let estimator = ModelTokenEstimator(providers.TokenCounts, provider.Key, model.WireModel,
            ModelTokenPolicy.Resolve(model.BehaviorId, config.Type))
        let promptLimit = entry?.Capabilities?.Limits?.MaxPromptTokens ?? config.ConfiguredPromptLimit(row)
        let longLimit = if live?.ContextTier == ContextTier.LongContext && entry != nil &&
            !entry.SupportedContextTiers.IsDefaultOrEmpty && entry.SupportedContextTiers.Contains(ContextTier.LongContext) {
            ContextBudget.LongContextLimit(entry)
        } else { 0L }
        return ProviderTurn(route, model,
            limit, converter, CreateProviderClient(), provider, dispatcher.Endpoint,
            userAgent ?? ProviderUserAgent.Capture(clientName, readEnvironment("TERM_PROGRAM")), policy, estimator, replay,
            config.HistoryOptions(route.ClientKind!!, model, policy, providers.FindProviderType, row,
                capabilities, live?.EnableCitations),
            anthropicBudget, providers.RejectedThinkingBindings, redaction, entry?.Name ?? row?.Name,
            if longLimit > 0L { longLimit } else { promptLimit }, replayProxy, ThinkingControls, ReplayRun)
    }

    private func TightenOutputLimit(limit float64?, cap float64?) float64? ->
        if let value = limit { if let ceiling = cap { Math.Min(value, ceiling) } else { value } } else { cap }

    internal async func SendAsync(request FetchRequest, cancellation CancellationToken) Task[FetchResponse] {
        using let response = await OpenAsync(request, cancellation).ConfigureAwait(false)
        using let buffer = MemoryStream()
        let chunk = [8192]uint8
        for {
            let pending = response.ReadAsync(chunk.AsMemory(), cancellation)
            let count = await pending.ConfigureAwait(false)
            if count == 0 { break }
            buffer.Write(chunk, 0, count)
        }
        return FetchResponse(response.Url, response.Status, response.StatusText, response.Headers, buffer.ToArray())
    }

    internal async func OpenAsync(request FetchRequest, cancellation CancellationToken) Task[FetchStream] {
        if request.TimeoutMs <= 0 || request.ReadTimeoutMs <= 0 || request.BodyLimitBytes < 0 {
            throw ArgumentOutOfRangeException(nameof(request))
        }
        ValidateTarget(request.Url)
        let headers = request.Headers.ToArray()
        ValidateHeaders(request.Url, headers)
        let ownerToken = request.Owner.Connection?.LifetimeToken ?? CancellationToken.None
        let registration = request.Registration ?? pending.Register(ownerToken: ownerToken)
        registration.Dispatch(pending)
        var deadline CancellationTokenSource? = nil
        var lifetime CancellationTokenSource? = nil
        var transferred = false
        try {
            let timer = if let total = request.TimeoutMs {
                CancellationTokenSource(TimeSpan.FromMilliseconds(total), clock)
            } else { CancellationTokenSource() }
            deadline = timer
            var linked CancellationTokenSource
            lock gate {
                shutdown.ThrowIfCancellationRequested()
                linked = CancellationTokenSource.CreateLinkedTokenSource(cancellation,
                    if request.HeadersTimeoutOnly { CancellationToken.None } else { timer.Token },
                    registration.Token, ownerToken, shutdown)
            }
            lifetime = linked
            using let headerLifetime = if request.HeadersTimeoutOnly {
                CancellationTokenSource.CreateLinkedTokenSource(linked.Token, timer.Token)
            } else { nil }
            let dispatchToken = headerLifetime?.Token ?? linked.Token
            let pending = SendHopsAsync(request, headers, dispatchToken)
            let response = await pending.ConfigureAwait(false)
            try {
                dispatchToken.ThrowIfCancellationRequested()
                if request.HeadersTimeoutOnly {
                    timer.Dispose()
                    deadline = nil
                }
                response.SetLifetime(clock, deadline, linked, cancellation, ownerToken, shutdown, registration, request.ReadTimeoutMs,
                    request.BodyLimitBytes, Untrack)
                transferred = true
                lock gate {
                    shutdown.ThrowIfCancellationRequested()
                    // Hand off the lease without a gap in shutdown tracking.
                    let _ = activeResponses.Add(response)
                    response.CompleteSend()
                    response.CloseOnCancellation()
                    return response
                }
            } catch (Exception) {
                response.Dispose()
                rethrow
            }
        } catch (error HttpRequestException) {
            if let version = TlsVersionUnsupportedException.FromHandshake(error) {
                throw HttpRequestException(HttpRequestError.SecureConnectionError, version.Message, version)
            }
            rethrow
        } catch (error Exception) {
            if error is OperationCanceledException && !cancellation.IsCancellationRequested &&
                !shutdown.IsCancellationRequested &&
                !registration.Token.IsCancellationRequested && !ownerToken.IsCancellationRequested &&
                (deadline?.IsCancellationRequested == true || error.InnerException is TimeoutException) {
                throw TimeoutException("HTTP request deadline expired.", error)
            }
            rethrow
        } finally {
            if !transferred {
                lifetime?.Dispose()
                deadline?.Dispose()
                registration.Dispose()
            }
        }
    }

    private async func SendHopsAsync(request FetchRequest, headers []FetchHeader, cancellation CancellationToken) Task[FetchStream] {
        var target = request.Url
        var method = request.Method
        var body = request.Body
        var crossedOrigin = false
        let allowReplay = request.AllowCrossOriginBodyReplay
        let pins = request.PinnedAddresses.ToArray()
        Admission.Demand(target)
        for hop in 0 ... 21 {
            cancellation.ThrowIfCancellationRequested()
            let host = NetworkAdmission.Normalize(target.IdnHost)
            if pins.Length != 0 && (host != NetworkAdmission.Normalize(request.Url.IdnHost) ||
                              (!request.AllowLocalhost && NetworkAdmission.IsLoopback(host))) {
                throw HttpRequestException("Pinned addresses do not permit the HTTP target.")
            }
            if pins.Length != 0 {
                for address in pins {
                    let loopback = NetworkAdmission.IsLoopbackAddress(address)
                    if (loopback && !request.AllowLocalhost) ||
                        (Admission.Offline && NetworkAdmission.IsLoopback(host) && !loopback) {
                        throw HttpRequestException("Pinned address is not permitted for the HTTP target.")
                    }
                }
            }
            let route = if Admission.Offline { nil } else {
                await FetchProxy.SelectAsync(FetchProxyContext(target, request.ProxyEnv ?? proxyEnvironment,
                    request.ProxyPolicy ?? proxyMode, request.Owner), proxyResolver, cancellation).ConfigureAwait(false)
            }
            if route != nil && pins.Length != 0 { throw HttpRequestException("Pinned HTTP targets require a direct connection.") }
            var proxyUrl = route?.AbsoluteUri
            var authorization string? = nil
            if route != nil && route.UserInfo.Length != 0 {
                let credentials = ProxyCredentials(route.UserInfo)
                credentials.Register(RegisterProxySecret)
                authorization = credentials.Authorization
                let endpoint = UriBuilder(route)
                endpoint.UserName = ""
                endpoint.Password = ""
                proxyUrl = endpoint.Uri.AbsoluteUri
            }
            let key = FetchClientKey(proxyUrl, TimeSpan.FromSeconds(10), TimeSpan.FromSeconds(4),
                TimeSpan.FromMinutes(2), request.NetworkingId, request.Decompress, authorization,
                AppleOriginTls: OperatingSystem.IsMacOS() && target.Scheme == "https")
            // A failed CONNECT can leave its proxy socket poolable, but the
            // dial callback only authenticates the first CONNECT on that socket.
            let exclusive = request.DisableConnectionReuse || (authorization != nil && target.Scheme == "https")
            request.ObserveHop?.Invoke(target)
            let pending = SendHopAsync(key, target, method, body, headers, pins, crossedOrigin,
                exclusive, request.TrackUpload, cancellation, request.Dispatch ?? request.DispatchState?.Written,
                if hop == 0 { request.DispatchState } else { nil })
            let response = await pending.ConfigureAwait(false)
            var transferred = false
            try {
                let status = response.Status
                let location = response.Location
                let next = if IsRedirect(status) && location != nil { Uri(target, location) } else { nil }
                let same = next != nil && next.IsAbsoluteUri && SameOrigin(target, next)
                if request.Redirect == FetchRedirect.Manual || next == nil ||
                    (request.Redirect == FetchRedirect.SameOrigin && !same) {
                    transferred = true
                    return response
                }
                if request.Redirect == FetchRedirect.Error || hop == 20 {
                    throw HttpRequestException("HTTP redirect refused or redirect limit exceeded.")
                }
                ValidateTarget(next)
                if !same && request.Redirect == FetchRedirect.RejectCrossOrigin {
                    throw HttpRequestException("Cross-origin HTTP redirect refused.")
                }
                Admission.Demand(next)
                if target.Scheme == "https" && next.Scheme == "http" {
                    throw HttpRequestException("HTTPS-to-HTTP redirect refused.")
                }
                if ((status == 301 || status == 302) && method == HttpMethod.Post) ||
                    (status == 303 && method != HttpMethod.Head && method != HttpMethod.Get) {
                    method = HttpMethod.Get
                    body = nil
                }
                if !same {
                    if body != nil && !allowReplay { throw HttpRequestException("Cross-origin HTTP redirect cannot replay a body.") }
                    crossedOrigin = true
                }
                target = next
            } finally {
                if !transferred { response.Dispose() }
            }
        }
        throw InvalidOperationException()
    }

    private async func SendHopAsync(key FetchClientKey, target Uri, method HttpMethod, body ReadOnlyMemory[uint8]?,
                                    headers []FetchHeader, pins []IPAddress, crossedOrigin bool, exclusive bool, trackUpload bool,
                                    cancellation CancellationToken, dispatch RequestWriteMarker?,
                                    dispatchState ModelDispatchState?) Task[FetchStream] {
        let (lease, send) = Rent(key, pins.Length != 0 || exclusive, cancellation)
        var response HttpResponseMessage? = nil
        var transferred = false
        try {
            using let transport = CancellationTokenSource.CreateLinkedTokenSource(cancellation, send.Cancellation.Token)
            using let message = MakeMessage(target, method, body, headers, crossedOrigin, trackUpload)
            if target.Scheme == "http" && key.ProxyAuthorization != nil {
                let _ = message.Headers.TryAddWithoutValidation("Proxy-Authorization", key.ProxyAuthorization)
            }
            if pins.Length != 0 { dialer.AttachPins(message, pins) }
            dispatchState?.BeginDispatch(transport.Token)
            let sending = SendRequest(lease.Client, message, transport.Token, dispatch)
            if customClient { BeforeCustomResponseAwaitForTest?.Invoke() }
            let headersReady = await sending.ConfigureAwait(false)
            response = headersReady
            let reading = headersReady.Content.ReadAsStreamAsync(transport.Token)
            let stream = await reading.ConfigureAwait(false)
            let result = FetchStream(target, headersReady, stream, lease, () -> ReleaseSend(send))
            transferred = true
            return result
        } finally {
            if !transferred {
                try {
                    try { response?.Dispose() }
                    finally { lease.Dispose() }
                } finally {
                    ReleaseSend(send)
                }
            }
        }
    }

    private func SendRequest(client HttpMessageInvoker, message HttpRequestMessage, token CancellationToken,
                             dispatch RequestWriteMarker?) Task[HttpResponseMessage] {
        if dispatch != nil { token.ThrowIfCancellationRequested() }
        using let tracking = dialer.TrackDispatch(if customClient { nil } else { dispatch }, token,
            if customClient { nil } else { message.Content as ProviderUploadContent })
        if customClient {
            if let marker = dispatch { return ConfirmCustomDispatchAsync(client, message, token, marker) }
        }
        return client.SendAsync(message, token)
    }

    private async func ConfirmCustomDispatchAsync(client HttpMessageInvoker, message HttpRequestMessage, token CancellationToken,
                                                  dispatch RequestWriteMarker) Task[HttpResponseMessage] {
        let gate = Object()
        var sending Task[HttpResponseMessage]? = nil
        var cancelledBeforeResponse = false
        using let registration = token.UnsafeRegister(_ -> {
            // Until the handler supplies a task, cancellation wins. After that, inspect the task, not its await.
            lock gate {
                if sending?.IsCompletedSuccessfully != true { cancelledBeforeResponse = true }
            }
        }, nil)
        token.ThrowIfCancellationRequested()
        let pending = client.SendAsync(message, token)
        lock gate {
            sending = pending
            // A handler callback can delay this observer even after the token is cancelled.
            if token.IsCancellationRequested { cancelledBeforeResponse = true }
        }
        let response = await pending.ConfigureAwait(false)
        lock gate {
            if !cancelledBeforeResponse { dispatch.MarkDispatched() }
        }
        return response
    }

    private func Rent(key FetchClientKey, exclusive bool, cancellation CancellationToken)
            (FetchClientPool.Lease, ActiveSend) {
        lock gate {
            shutdown.ThrowIfCancellationRequested()
            cancellation.ThrowIfCancellationRequested()
            let lease = pool.Rent(key, exclusive)
            // Cancel the HTTP send directly even if a proxy callback stalls shared shutdown.
            let send = ActiveSend()
            let _ = activeSends.Add(send)
            return (lease, send)
        }
    }

    private func ReleaseSend(send ActiveSend) {
        var removed bool
        lock gate {
            removed = activeSends.Remove(send)
        }
        if removed { send.Cancellation.Dispose() }
        send.Cleaned.SetResult()
    }

    private func MakeMessage(target Uri, method HttpMethod, body ReadOnlyMemory[uint8]?, headers []FetchHeader,
                             crossedOrigin bool, trackUpload bool) HttpRequestMessage {
        let message = HttpRequestMessage(method, target)
        try {
            if let bytes = body {
                message.Content = if trackUpload { ProviderUploadContent(bytes) } else { ReadOnlyMemoryContent(bytes) }
            }
            for header in headers {
                let name = header.Name.ToLowerInvariant()
                if crossedOrigin && name != "accept" && name != "accept-encoding" && name != "accept-language" { continue }
                if name == "host" {
                    if target.Scheme == "http" {
                        try { message.Headers.Host = header.Value }
                        catch (FormatException) { throw ArgumentException("Invalid HTTP Host header.") }
                    }
                    continue
                }
                if !message.Headers.TryAddWithoutValidation(header.Name, header.Value) {
                    let _ = message.Content?.Headers.TryAddWithoutValidation(header.Name, header.Value)
                }
            }
            return message
        } catch (Exception) {
            message.Dispose()
            rethrow
        }
    }

    private func ValidateHeaders(target Uri, headers []FetchHeader) {
        var hostSeen = false
        for header in headers {
            if let error = HeaderValidationError(target, header.Name, header.Value, ref hostSeen) {
                throw ArgumentException(error)
            }
        }
    }

    shared {
        internal func SameOrigin(first Uri, second Uri) bool ->
            first.Scheme == second.Scheme && first.Port == second.Port &&
            string.Equals(first.IdnHost, second.IdnHost, StringComparison.OrdinalIgnoreCase)

        internal func HeaderValidationError(target Uri, field string, value string?, ref hostSeen bool) string? {
            if field.Length == 0 { return "Invalid HTTP header name." }
            for ch in field {
                if !(ch >= 'a' && ch <= 'z') && !(ch >= 'A' && ch <= 'Z') &&
                    !(ch >= '0' && ch <= '9') && "!#$%&'*+-.^_`|~".IndexOf(ch) < 0 {
                    return "Invalid HTTP header name."
                }
            }
            if value == nil { return "HTTP header value must not be null." }
            for ch in value {
                if (ch < ' ' && ch != '\t') || ch == '\u007f' { return "Invalid HTTP header value." }
            }
            let name = field.ToLowerInvariant()
            if name is "content-length" or "transfer-encoding" or "connection" or "proxy-connection" or
                "keep-alive" or "upgrade" or "trailer" or "te" or "expect" or "proxy-authorization" {
                return "HTTP header is reserved for the transport."
            }
            if name == "host" {
                if hostSeen { return "Duplicate HTTP Host header." }
                hostSeen = true
                if target.Scheme == "https" && !MatchesAuthority(target, value) {
                    return "HTTPS Host header must match the request authority."
                }
            }
            return nil
        }

        private func MatchesAuthority(target Uri, value string) bool {
            let host = if target.HostNameType == UriHostNameType.IPv6 { "[${target.IdnHost}]" } else { target.IdnHost }
            return (target.IsDefaultPort && string.Equals(host, value, StringComparison.OrdinalIgnoreCase)) ||
                string.Equals("$host:${target.Port}", value, StringComparison.OrdinalIgnoreCase)
        }
    }

    private func ValidateTarget(target Uri) {
        if !target.IsAbsoluteUri || (target.Scheme != "http" && target.Scheme != "https") ||
            target.Host.Length == 0 || target.UserInfo.Length != 0 {
            throw ArgumentException("Expected an absolute HTTP or HTTPS URL without user information.")
        }
    }

    private func IsRedirect(status int32) bool ->
        status == 301 || status == 302 || status == 303 || status == 307 || status == 308
}
