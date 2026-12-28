package Galaxy.Runtime.Core

import System
import System.IO
import System.Net
import System.Net.Http
import System.Net.Sockets
import System.Runtime.InteropServices
import System.Threading
import System.Threading.Tasks

internal sealed class RequestWriteMarker {
    private var dispatched int32
    internal prop IsDispatched bool -> Volatile.Read(in dispatched) != 0
    internal func MarkDispatched() -> Volatile.Write(ref dispatched, 1)
}

internal sealed class FetchDialer(admission NetworkAdmission, trust FetchTrustRoots,
                                  resolve Func[string, CancellationToken, Task[[]IPAddress]]? = nil,
                                  dial Func[[]IPAddress, int32, CancellationToken, ValueTask[Stream]]? = nil,
                                  shutdown CancellationToken = default(CancellationToken)) {
    private let pinsKey HttpRequestOptionsKey[[]IPAddress] = HttpRequestOptionsKey[[]IPAddress]("Galaxy.Fetch.Pins")
    private let tunnelTarget HttpRequestOptionsKey[Uri] = HttpRequestOptionsKey[Uri]("Galaxy.Fetch.TunnelTarget")
    private let writing AsyncLocal[DispatchScope?] = AsyncLocal[DispatchScope?]()
    private let sendingBytes AsyncLocal[RequestWriteMarker?] = AsyncLocal[RequestWriteMarker?]()

    internal func TrackDispatch(dispatch RequestWriteMarker?, token CancellationToken,
                                upload ProviderUploadContent?) IDisposable? {
        let previous = writing.Value
        if dispatch == nil && upload == nil && previous == nil { return nil }
        let tracking = DispatchScope(writing, previous, dispatch, token, upload)
        writing.Value = tracking
        return tracking
    }

    private sealed class DispatchScope(context AsyncLocal[DispatchScope?], previous DispatchScope?,
                                       dispatch RequestWriteMarker?, token CancellationToken,
                                       upload ProviderUploadContent?) : IDisposable {
        internal let Marker RequestWriteMarker? = dispatch
        internal let Token CancellationToken = token
        internal prop UploadStarted bool -> upload?.BodyWriteStarted == true

        public func Dispose() { context.Value = previous }
    }

    internal func AttachPins(message HttpRequestMessage, addresses []IPAddress) { message.Options.Set(pinsKey, addresses) }

    internal func ObserveRequestWrites(stream Stream) Stream -> RequestWriteStream(stream, writing, sendingBytes)

    internal func Build(key FetchClientKey) HttpMessageInvoker {
        let proxy = if key.Proxy == nil { nil } else { Uri(key.Proxy) }
        let appleProxyTls = OperatingSystem.IsMacOS() && proxy?.Scheme == "https"
        let appleTunnel = key.AppleOriginTls && proxy != nil
        let handler = SocketsHttpHandler{
            AllowAutoRedirect: false, UseCookies: false, ConnectTimeout: key.ConnectTimeout,
            PooledConnectionIdleTimeout: key.IdleTimeout, PooledConnectionLifetime: key.ConnectionLifetime, MaxResponseDrainSize: 0,
            UseProxy: proxy != nil && !appleTunnel,
            AutomaticDecompression: if key.Decompress {
                DecompressionMethods.GZip | DecompressionMethods.Deflate | DecompressionMethods.Brotli
            } else { DecompressionMethods.None }
        }
        if key.NetworkingId != nil {
            handler.ActivityHeadersPropagator = nil
            // Observe provider writes after TCP, proxy tunneling, and TLS setup.
            handler.PlaintextStreamFilter = (context, _) -> ValueTask[Stream](
                if context.InitialRequestMessage.Method == HttpMethod.Connect { context.PlaintextStream }
                else { ObserveRequestWrites(context.PlaintextStream) })
        }
        var tunnel HttpMessageInvoker? = nil
        try {
            if proxy != nil {
                if admission.Offline || (proxy.Scheme != "http" && proxy.Scheme != "https") ||
                    proxy.Host.Length == 0 || proxy.UserInfo.Length != 0 {
                    throw InvalidOperationException("Unsupported HTTP proxy route.")
                }
                if !appleTunnel { handler.Proxy = WebProxy(if appleProxyTls { AppleHttpUri(proxy) } else { proxy }) }
            }
            if appleTunnel {
                tunnel = BuildAppleTunnel(proxy!!, key.ConnectTimeout)
                let invoker = tunnel
                handler.ConnectCallback = (context, token) -> ConnectAppleTunnelAsync(invoker, proxy!!, context, key.ProxyAuthorization, token)
            } else if key.AppleOriginTls || appleProxyTls {
                handler.ConnectCallback = (context, token) -> ConnectAppleTlsAsync(context,
                    if appleProxyTls { proxy!! } else { OriginalTarget(context.InitialRequestMessage) }, token)
            } else {
                handler.ConnectCallback = (context, token) -> ConnectAsync(context, token, key.ProxyAuthorization)
            }
            if !OperatingSystem.IsMacOS() {
                trust.Configure(handler.SslOptions)
                return HttpMessageInvoker(handler, true)
            }
            return HttpMessageInvoker(AppleFetchHandler(handler, key.AppleOriginTls, tunnelTarget, tunnel), true)
        } catch (Exception) {
            tunnel?.Dispose()
            handler.Dispose()
            rethrow
        }
    }

    private sealed class RequestWriteStream(inner Stream, writing AsyncLocal[DispatchScope?],
                                            sendingBytes AsyncLocal[RequestWriteMarker?]) : Stream {
        public override prop CanRead bool -> inner.CanRead
        public override prop CanSeek bool -> inner.CanSeek
        public override prop CanWrite bool -> inner.CanWrite
        public override prop Length int64 -> inner.Length
        public override prop Position int64 {
            get { return inner.Position }
            set { inner.Position = value }
        }

        public override func Flush() {
            try { inner.Flush() }
            catch (error Exception) when (IsUploadTimeout(writing.Value, CancellationToken.None, error)) {
                throw ProviderUploadTimeoutException()
            }
        }

        public override func FlushAsync(token CancellationToken) Task ->
            if writing.Value is DispatchScope tracked && tracked.UploadStarted {
                FlushUploadAsync(tracked, token)
            } else { inner.FlushAsync(token) }

        private async func FlushUploadAsync(tracked DispatchScope, token CancellationToken) Task {
            tracked.Token.ThrowIfCancellationRequested()
            try { await inner.FlushAsync(if token.CanBeCanceled { token } else { tracked.Token }).ConfigureAwait(false) }
            catch (error Exception) when (IsUploadTimeout(tracked, token, error)) {
                throw ProviderUploadTimeoutException()
            }
        }
        public override func Seek(offset int64, origin SeekOrigin) int64 -> inner.Seek(offset, origin)
        public override func SetLength(value int64) -> inner.SetLength(value)
        public override func Read(buffer []uint8, offset int32, count int32) int32 -> inner.Read(buffer, offset, count)
        public override func Read(buffer Span[uint8]) int32 -> inner.Read(buffer)
        public override func ReadAsync(buffer Memory[uint8], token CancellationToken) ValueTask[int32] -> inner.ReadAsync(buffer, token)
        public override func ReadAsync(buffer []uint8, offset int32, count int32, token CancellationToken) Task[int32] ->
            inner.ReadAsync(buffer, offset, count, token)

        // The stream is pooled. Use the sending request's scope, not the request that opened the connection.
        public override func WriteAsync(buffer ReadOnlyMemory[uint8], token CancellationToken) ValueTask {
            if !buffer.IsEmpty && writing.Value is DispatchScope request {
                let marker = request.Marker
                if request.UploadStarted || (marker != nil && !marker.IsDispatched) {
                    return WriteObservedAsync(buffer, token, request, marker)
                }
            }
            return inner.WriteAsync(buffer, token)
        }

        private async func WriteObservedAsync(buffer ReadOnlyMemory[uint8], token CancellationToken,
                                             tracked DispatchScope, marker RequestWriteMarker?) ValueTask {
            tracked.Token.ThrowIfCancellationRequested()
            let previous = sendingBytes.Value
            if marker != nil && !marker.IsDispatched { sendingBytes.Value = marker }
            try {
                let pending = inner.WriteAsync(buffer, if token.CanBeCanceled { token } else { tracked.Token })
                await pending.ConfigureAwait(false)
                marker?.MarkDispatched()
            } catch (error Exception) when (IsUploadTimeout(tracked, token, error)) {
                throw ProviderUploadTimeoutException()
            } finally { sendingBytes.Value = previous }
        }

        public override func WriteAsync(buffer []uint8, offset int32, count int32, token CancellationToken) Task ->
            WriteAsync(ReadOnlyMemory[uint8](buffer, offset, count), token).AsTask()

        public override func Write(buffer ReadOnlySpan[uint8]) {
            let hasBytes = !buffer.IsEmpty
            try { inner.Write(buffer) }
            catch (error Exception) when (hasBytes && IsUploadTimeout(writing.Value, CancellationToken.None, error)) {
                throw ProviderUploadTimeoutException()
            }
            if hasBytes { writing.Value?.Marker?.MarkDispatched() }
        }

        public override func Write(buffer []uint8, offset int32, count int32) ->
            Write(ReadOnlySpan[uint8](buffer, offset, count))

        // HTTP/1.1 may emit the buffered body (or its terminating chunk) after serialization returns.
        // Only writes and flushes consult this marker; the subsequent response read does not.
        private func IsUploadTimeout(tracked DispatchScope?, token CancellationToken, error Exception) bool ->
            tracked != nil && tracked.UploadStarted && !tracked.Token.IsCancellationRequested && !token.IsCancellationRequested &&
                ProviderUploadTimeoutException.IsExplicitTimeout(error)

        protected override func Dispose(disposing bool) {
            if disposing { inner.Dispose() }
            base.Dispose(disposing)
        }
    }

    private func BuildAppleTunnel(proxy Uri, timeout TimeSpan) HttpMessageInvoker {
        let handler = SocketsHttpHandler{
            UseProxy: false, UseCookies: false, AllowAutoRedirect: false, ConnectTimeout: timeout,
            PooledConnectionLifetime: TimeSpan.Zero, MaxResponseDrainSize: 0, ActivityHeadersPropagator: nil,
            ConnectCallback: (context, token) -> ConnectAppleProxyAsync(context, proxy, token)
        }
        return HttpMessageInvoker(handler, true)
    }

    private async func ConnectAppleProxyAsync(context SocketsHttpConnectionContext, proxy Uri,
                                             token CancellationToken) ValueTask[Stream] {
        if proxy.Scheme == "https" { return await ConnectAppleTlsAsync(context, proxy, token).ConfigureAwait(false) }
        let target = OriginalTarget(context.InitialRequestMessage)
        return await ConnectAsync(target, context.DnsEndPoint, Array.Empty[IPAddress](), token).ConfigureAwait(false)
    }

    private async func ConnectAppleTunnelAsync(client HttpMessageInvoker, proxy Uri, context SocketsHttpConnectionContext,
                                              authorization string?, token CancellationToken) ValueTask[Stream] {
        using let linked = CancellationTokenSource.CreateLinkedTokenSource(token, shutdown)
        let target = OriginalTarget(context.InitialRequestMessage)
        admission.Demand(target)
        using let request = HttpRequestMessage(HttpMethod.Connect, AppleHttpUri(proxy))
        request.Options.Set(tunnelTarget, target)
        request.Headers.Host = AppleAuthority(target, true)
        if authorization != nil { let _ = request.Headers.TryAddWithoutValidation("Proxy-Authorization", authorization) }
        let response = await client.SendAsync(request, linked.Token).ConfigureAwait(false)
        try {
            if !response.IsSuccessStatusCode {
                throw HttpRequestException(HttpRequestError.ProxyTunnelError, "HTTP proxy rejected CONNECT.", statusCode: response.StatusCode)
            }
            let transport = await response.Content.ReadAsStreamAsync(linked.Token).ConfigureAwait(false)
            // A successful CONNECT transfers ownership of the upgraded connection to its content stream.
            return await AppleFetchTls.OpenAsync(transport, target.IdnHost, trust, linked.Token).ConfigureAwait(false)
        } catch (Exception) {
            response.Dispose()
            rethrow
        }
    }

    private func OriginalTarget(request HttpRequestMessage) Uri ->
        if request.Options.TryGetValue(tunnelTarget, out let target) { target } else { request.RequestUri!! }

    private async func ConnectAppleTlsAsync(context SocketsHttpConnectionContext, tlsTarget Uri,
                                           token CancellationToken) ValueTask[Stream] {
        using let linked = CancellationTokenSource.CreateLinkedTokenSource(token, shutdown)
        let request = context.InitialRequestMessage
        let pins = if request.Options.TryGetValue(pinsKey, out let pinned) { pinned } else { Array.Empty[IPAddress]() }
        let transport = await ConnectWithTokenAsync(OriginalTarget(request), context.DnsEndPoint, pins, linked.Token).ConfigureAwait(false)
        return await AppleFetchTls.OpenAsync(transport, tlsTarget.IdnHost, trust, linked.Token).ConfigureAwait(false)
    }

    internal sealed class AppleFetchHandler : DelegatingHandler {
        private let originTls bool
        private let targetKey HttpRequestOptionsKey[Uri]
        private let tunnel HttpMessageInvoker?

        internal init(handler HttpMessageHandler, originTls bool, targetKey HttpRequestOptionsKey[Uri],
                      tunnel HttpMessageInvoker?) : base(handler) {
            this.originTls = originTls
            this.targetKey = targetKey
            this.tunnel = tunnel
        }

        protected override func Send(request HttpRequestMessage, token CancellationToken) HttpResponseMessage ->
            throw NotSupportedException("The macOS fetch transport requires asynchronous requests.")

        protected override async func SendAsync(request HttpRequestMessage, token CancellationToken) Task[HttpResponseMessage] {
            let url = request.RequestUri!!
            if (url.Scheme == "https") != originTls {
                throw InvalidOperationException("macOS HTTP connection does not match its TLS policy.")
            }
            if originTls {
                // The handler owns HTTP only. Keep the original URL for admission, SNI and hostname verification.
                request.Options.Set(targetKey, url)
                request.RequestUri = AppleHttpUri(url)
                request.Headers.Host = AppleAuthority(url, !url.IsDefaultPort)
            }
            try {
                return await base.SendAsync(request, token).ConfigureAwait(false)
            } catch (error HttpRequestException) {
                // ConnectCallback adds a generic connection error wrapper around CONNECT failures.
                let cause = error.InnerException as HttpRequestException
                if cause != nil && (cause.HttpRequestError == HttpRequestError.ProxyTunnelError ||
                                    cause.HttpRequestError == HttpRequestError.SecureConnectionError) {
                    throw HttpRequestException(cause.HttpRequestError, cause.Message, cause, cause.StatusCode)
                }
                rethrow
            }
        }

        protected override func Dispose(disposing bool) {
            if disposing { tunnel?.Dispose() }
            base.Dispose(disposing)
        }
    }

    internal sealed class RequestSocketStream(socket Socket, sendingBytes AsyncLocal[RequestWriteMarker?])
                                      : NetworkStream(socket, true) {
        public override func WriteAsync(buffer ReadOnlyMemory[uint8], token CancellationToken) ValueTask {
            if let marker = sendingBytes.Value {
                if !marker.IsDispatched && !buffer.IsEmpty { return SendObservedAsync(buffer, token, marker) }
            }
            return base.WriteAsync(buffer, token)
        }

        public override func WriteAsync(buffer []uint8, offset int32, count int32, token CancellationToken) Task ->
            WriteAsync(ReadOnlyMemory[uint8](buffer, offset, count), token).AsTask()

        private async func SendObservedAsync(buffer ReadOnlyMemory[uint8], token CancellationToken,
                                            marker RequestWriteMarker) ValueTask {
            token.ThrowIfCancellationRequested()
            using let send = SocketAsyncEventArgs()
            send.SetBuffer(MemoryMarshal.AsMemory(buffer))
            let completed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            send.Completed += (_, _) -> { let _ = completed.TrySetResult() }
            using let registration = token.Register(() -> socket.Dispose())
            if socket.SendAsync(send) { await completed.Task.ConfigureAwait(false) }
            let count = send.BytesTransferred
            CheckSendResult(count, send.SocketError, token, marker)
            if count < buffer.Length {
                token.ThrowIfCancellationRequested()
                let remaining = base.WriteAsync(buffer.Slice(count), token)
                await remaining.ConfigureAwait(false)
            }
        }

        shared {
            internal func CheckSendResult(count int32, error SocketError, token CancellationToken,
                                          marker RequestWriteMarker) {
                // Record any reported prefix before interpreting the completion status.
                if count > 0 { marker.MarkDispatched() }
                if error != SocketError.Success {
                    token.ThrowIfCancellationRequested()
                    throw IOException("HTTP transport write failed.", SocketException(int32(error)))
                }
                if count == 0 { throw IOException("HTTP transport accepted no bytes.") }
            }
        }
    }

    private func ConnectAsync(context SocketsHttpConnectionContext, cancellation CancellationToken, authorization string?) ValueTask[Stream] {
        let request = context.InitialRequestMessage
        // The handler creates a fresh CONNECT message for a new tunnel.
        if authorization != nil && request.Method == HttpMethod.Connect {
            let _ = request.Headers.TryAddWithoutValidation("Proxy-Authorization", authorization)
        }
        let pins = if request.Options.TryGetValue(pinsKey, out let pinned) { pinned } else { Array.Empty[IPAddress]() }
        return ConnectAsync(request.RequestUri!!, context.DnsEndPoint, pins, cancellation)
    }

    internal async func ConnectAsync(target Uri, endpoint DnsEndPoint, pins []IPAddress,
                                    cancellation CancellationToken) ValueTask[Stream] {
        using let linked = CancellationTokenSource.CreateLinkedTokenSource(cancellation, shutdown)
        return await ConnectWithTokenAsync(target, endpoint, pins, linked.Token).ConfigureAwait(false)
    }

    private async func ConnectWithTokenAsync(target Uri, endpoint DnsEndPoint, pins []IPAddress,
                                            token CancellationToken) ValueTask[Stream] {
        shutdown.ThrowIfCancellationRequested()
        token.ThrowIfCancellationRequested()
        admission.Demand(target)
        let host = NetworkAdmission.Normalize(endpoint.Host)
        if admission.Offline && (host != NetworkAdmission.Normalize(target.IdnHost) || endpoint.Port != target.Port ||
            (NetworkAdmission.IsLoopback(host) && Array.Exists(pins, address -> !NetworkAdmission.IsLoopbackAddress(address)))) {
            throw InvalidOperationException("Offline HTTP connection must use the admitted endpoint.")
        }
        let resolver = resolve ?? Resolve
        let connector = dial ?? DialAsync
        let addresses = if pins.Length != 0 { pins }
            else if host == "localhost" { []IPAddress{IPAddress.IPv6Loopback, IPAddress.Loopback} }
            else if IPAddress.TryParse(host, out let literal) { []IPAddress{literal} }
            else { await resolver(endpoint.Host, token).ConfigureAwait(false) }
        shutdown.ThrowIfCancellationRequested()
        token.ThrowIfCancellationRequested()
        return await connector(addresses, endpoint.Port, token).ConfigureAwait(false)
    }

    shared {
        private func AppleHttpUri(url Uri) Uri {
            let builder = UriBuilder(url)
            builder.Scheme = "http"
            builder.Port = url.Port
            return builder.Uri
        }

        private func AppleAuthority(url Uri, includePort bool) string {
            let host = if url.HostNameType == UriHostNameType.IPv6 { url.Host } else { url.IdnHost }
            return if includePort { "$host:${url.Port}" } else { host }
        }

        private func Resolve(host string, cancellation CancellationToken) Task[[]IPAddress] ->
            Dns.GetHostAddressesAsync(host, cancellation)
    }

    private async func DialAsync(addresses []IPAddress, port int32, cancellation CancellationToken) ValueTask[Stream] {
        let socket = Socket(SocketType.Stream, ProtocolType.Tcp)
        try {
            let connecting = socket.ConnectAsync(addresses, port, cancellation)
            await connecting.ConfigureAwait(false)
            return RequestSocketStream(socket, sendingBytes)
        } catch (Exception) {
            socket.Dispose()
            rethrow
        }
    }
}
