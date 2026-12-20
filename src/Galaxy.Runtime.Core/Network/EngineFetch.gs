package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import System
import System.IO
import System.Linq
import System.Net
import System.Net.Http
import System.Threading
import System.Threading.Tasks

internal enum FetchRedirect { Follow, SameOrigin, Manual, Error, RejectCrossOrigin }
internal enum FetchOwnerKind { None, Connection, Session, Runtime }
internal data class FetchOwner(Kind FetchOwnerKind, Connection ConnectionScope? = nil, Session SessionScope? = nil)
internal data class FetchHeader(Name string, Value string)

internal sealed class FetchRequest(url Uri) {
    internal let Url Uri = url
    internal var Method HttpMethod = HttpMethod.Get
    internal var Headers []FetchHeader = Array.Empty[FetchHeader]()
    internal prop Body ReadOnlyMemory[uint8]?
    internal var Redirect FetchRedirect = FetchRedirect.Follow
    internal prop TimeoutMs int32?
    internal var ReadTimeoutMs int32 = 700000
    internal prop BodyLimitBytes int64?
    internal prop DisableConnectionReuse bool
    internal prop ProxyEnv FetchProxyEnvironment?
    internal prop ProxyPolicy ProxyMode?
    internal var PinnedAddresses []IPAddress = Array.Empty[IPAddress]()
    internal prop AllowLocalhost bool
    internal prop RequestId int64?
    internal var Owner FetchOwner = FetchOwner(FetchOwnerKind.None)
}

internal data class FetchResponse(Url Uri, Status int32, StatusText string, Headers []FetchHeader, Body []uint8)

internal sealed class EngineFetch : IDisposable {
    internal let Admission NetworkAdmission
    private let clock TimeProvider
    private let proxyMode ProxyMode
    private let proxyEnvironment FetchProxyEnvironment
    private let proxyResolver Func[FetchProxyContext, CancellationToken, ValueTask[FetchProxyRoute?]]?
    private let dialer FetchDialer
    private let pool FetchClientPool
    private let pending FetchCancellation = FetchCancellation()

    internal init(launch LaunchConfiguration, clock TimeProvider, read Func[string, string?], warn Action[string],
                  resolve Func[string, CancellationToken, Task[[]IPAddress]]? = nil,
                  dial Func[[]IPAddress, int32, CancellationToken, ValueTask[Stream]]? = nil,
                  proxyResolver Func[FetchProxyContext, CancellationToken, ValueTask[FetchProxyRoute?]]? = nil) {
        Admission = NetworkAdmission(launch)
        this.clock = clock
        proxyMode = launch.ProxyMode
        proxyEnvironment = FetchProxyEnvironment.Capture(read)
        this.proxyResolver = proxyResolver
        dialer = FetchDialer(Admission, FetchTrustRoots(read, warn),
            resolve ?? FetchDialer.Resolve, dial ?? FetchDialer.DialAsync)
        pool = FetchClientPool(dialer.Build)
    }

    public func Dispose() -> pool.Dispose()

    internal func CancelAsync(requestId int64) Task -> pending.CancelAsync(requestId)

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
        let registration = pending.Register(request.RequestId)
        var deadline CancellationTokenSource? = nil
        var lifetime CancellationTokenSource? = nil
        var transferred = false
        try {
            let timer = if let total = request.TimeoutMs {
                CancellationTokenSource(TimeSpan.FromMilliseconds(total), clock)
            } else { CancellationTokenSource() }
            deadline = timer
            let linked = CancellationTokenSource.CreateLinkedTokenSource(cancellation, timer.Token,
                registration?.Token ?? CancellationToken.None)
            lifetime = linked
            let pending = SendHopsAsync(request, linked.Token)
            let response = await pending.ConfigureAwait(false)
            response.SetLifetime(clock, timer, linked, cancellation, registration, request.ReadTimeoutMs, request.BodyLimitBytes)
            transferred = true
            return response
        } catch (error Exception) {
            if error is OperationCanceledException && !cancellation.IsCancellationRequested &&
                registration?.Token.IsCancellationRequested != true &&
                (deadline?.IsCancellationRequested == true || error.InnerException is TimeoutException) {
                throw TimeoutException("HTTP request deadline expired.", error)
            }
            rethrow
        } finally {
            if !transferred {
                lifetime?.Dispose()
                deadline?.Dispose()
                registration?.Dispose()
            }
        }
    }

    private async func SendHopsAsync(request FetchRequest, cancellation CancellationToken) Task[FetchStream] {
        var target = request.Url
        var method = request.Method
        var body = request.Body
        var forwardCredentials = true
        let pins = request.PinnedAddresses.ToArray()
        for hop in 0 ... 21 {
            ValidateTarget(target)
            Admission.Demand(target)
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
            let key = FetchClientKey(route?.AbsoluteUri, TimeSpan.FromSeconds(10), TimeSpan.FromSeconds(4))
            let pending = SendHopAsync(key, target, method, body, request.Headers, pins, forwardCredentials,
                request.DisableConnectionReuse, cancellation)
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
                if !same { forwardCredentials = false }
                if ((status == 301 || status == 302) && method == HttpMethod.Post) ||
                    (status == 303 && method != HttpMethod.Head && method != HttpMethod.Get) {
                    method = HttpMethod.Get
                    body = nil
                }
                target = next
            } finally {
                if !transferred { response.Dispose() }
            }
        }
        throw InvalidOperationException()
    }

    private async func SendHopAsync(key FetchClientKey, target Uri, method HttpMethod, body ReadOnlyMemory[uint8]?,
                                    headers []FetchHeader, pins []IPAddress, forwardCredentials bool, exclusive bool,
                                    cancellation CancellationToken) Task[FetchStream] {
        let lease = pool.Rent(key, pins.Length != 0 || exclusive)
        var response HttpResponseMessage? = nil
        var transferred = false
        try {
            using let message = MakeMessage(target, method, body, headers, forwardCredentials)
            if pins.Length != 0 { dialer.AttachPins(message, pins) }
            let sending = lease.Client.SendAsync(message, cancellation)
            let headersReady = await sending.ConfigureAwait(false)
            response = headersReady
            let reading = headersReady.Content.ReadAsStreamAsync(cancellation)
            let stream = await reading.ConfigureAwait(false)
            let result = FetchStream(target, headersReady, stream, lease)
            transferred = true
            return result
        } finally {
            if !transferred {
                response?.Dispose()
                lease.Dispose()
            }
        }
    }

    private func MakeMessage(target Uri, method HttpMethod, body ReadOnlyMemory[uint8]?, headers []FetchHeader,
                             forwardCredentials bool) HttpRequestMessage {
        let message = HttpRequestMessage(method, target)
        try {
            if let bytes = body { message.Content = ReadOnlyMemoryContent(bytes) }
            for header in headers {
                let name = header.Name.ToLowerInvariant()
                if name == "proxy-authorization" || (!forwardCredentials &&
                    (name == "authorization" || name == "cookie" || name == "host")) { continue }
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

    private func ValidateTarget(target Uri) {
        if !target.IsAbsoluteUri || (target.Scheme != "http" && target.Scheme != "https") ||
            target.Host.Length == 0 || target.UserInfo.Length != 0 {
            throw ArgumentException("Expected an absolute HTTP or HTTPS URL without user information.")
        }
    }

    private func IsRedirect(status int32) bool ->
        status == 301 || status == 302 || status == 303 || status == 307 || status == 308

    private func SameOrigin(first Uri, second Uri) bool ->
        first.Scheme == second.Scheme && first.Port == second.Port &&
        string.Equals(first.IdnHost, second.IdnHost, StringComparison.OrdinalIgnoreCase)
}
