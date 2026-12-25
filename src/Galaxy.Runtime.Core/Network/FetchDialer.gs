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
    private let writing AsyncLocal[DispatchScope?] = AsyncLocal[DispatchScope?]()
    private let sendingBytes AsyncLocal[RequestWriteMarker?] = AsyncLocal[RequestWriteMarker?]()

    internal func TrackDispatch(dispatch RequestWriteMarker?, token CancellationToken) IDisposable? {
        let previous = writing.Value
        if dispatch == nil && previous == nil { return nil }
        let tracking = DispatchScope(writing, previous, dispatch, token)
        writing.Value = tracking
        return tracking
    }

    private sealed class DispatchScope(context AsyncLocal[DispatchScope?], previous DispatchScope?,
                                       dispatch RequestWriteMarker?, token CancellationToken) : IDisposable {
        internal let Marker RequestWriteMarker? = dispatch
        internal let Token CancellationToken = token

        public func Dispose() { context.Value = previous }
    }

    internal func AttachPins(message HttpRequestMessage, addresses []IPAddress) { message.Options.Set(pinsKey, addresses) }

    internal func Build(key FetchClientKey) HttpMessageInvoker {
        let handler = SocketsHttpHandler{
            AllowAutoRedirect: false, UseCookies: false, ConnectTimeout: key.ConnectTimeout,
            PooledConnectionIdleTimeout: key.IdleTimeout, PooledConnectionLifetime: key.ConnectionLifetime, MaxResponseDrainSize: 0,
            UseProxy: key.Proxy != nil, ConnectCallback: (context, token) -> ConnectAsync(context, token, key.ProxyAuthorization),
            AutomaticDecompression: if key.Decompress {
                DecompressionMethods.GZip | DecompressionMethods.Deflate | DecompressionMethods.Brotli
            } else { DecompressionMethods.None }
        }
        if key.NetworkingId != nil {
            handler.ActivityHeadersPropagator = nil
            // Observe provider writes after TCP, proxy tunneling, and TLS setup.
            handler.PlaintextStreamFilter = (context, _) -> ValueTask[Stream](
                if context.InitialRequestMessage.Method == HttpMethod.Connect { context.PlaintextStream }
                else { RequestWriteStream(context.PlaintextStream, writing, sendingBytes) })
        }
        try {
            if let route = key.Proxy {
                let url = Uri(route)
                if admission.Offline || (url.Scheme != "http" && url.Scheme != "https") ||
                    url.Host.Length == 0 || url.UserInfo.Length != 0 {
                    throw InvalidOperationException("Unsupported HTTP proxy route.")
                }
                handler.Proxy = WebProxy(url)
            }
            trust.Configure(handler.SslOptions)
            return HttpMessageInvoker(handler, true)
        } catch (Exception) {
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

        public override func Flush() -> inner.Flush()
        public override func FlushAsync(token CancellationToken) Task -> inner.FlushAsync(token)
        public override func Seek(offset int64, origin SeekOrigin) int64 -> inner.Seek(offset, origin)
        public override func SetLength(value int64) -> inner.SetLength(value)
        public override func Read(buffer []uint8, offset int32, count int32) int32 -> inner.Read(buffer, offset, count)
        public override func Read(buffer Span[uint8]) int32 -> inner.Read(buffer)
        public override func ReadAsync(buffer Memory[uint8], token CancellationToken) ValueTask[int32] -> inner.ReadAsync(buffer, token)
        public override func ReadAsync(buffer []uint8, offset int32, count int32, token CancellationToken) Task[int32] ->
            inner.ReadAsync(buffer, offset, count, token)

        // The stream is pooled. Use the sending request's scope, not the request that opened the connection.
        public override func WriteAsync(buffer ReadOnlyMemory[uint8], token CancellationToken) ValueTask {
            if !buffer.IsEmpty {
                if let request = writing.Value {
                    if let marker = request.Marker {
                        if !marker.IsDispatched { return WriteObservedAsync(buffer, token, marker, request.Token) }
                    }
                }
            }
            return inner.WriteAsync(buffer, token)
        }

        private async func WriteObservedAsync(buffer ReadOnlyMemory[uint8], token CancellationToken,
                                             marker RequestWriteMarker, requestToken CancellationToken) ValueTask {
            requestToken.ThrowIfCancellationRequested()
            let previous = sendingBytes.Value
            sendingBytes.Value = marker
            try {
                let pending = inner.WriteAsync(buffer, if token.CanBeCanceled { token } else { requestToken })
                await pending.ConfigureAwait(false)
                marker.MarkDispatched()
            } finally { sendingBytes.Value = previous }
        }

        public override func WriteAsync(buffer []uint8, offset int32, count int32, token CancellationToken) Task ->
            WriteAsync(ReadOnlyMemory[uint8](buffer, offset, count), token).AsTask()

        public override func Write(buffer ReadOnlySpan[uint8]) {
            inner.Write(buffer)
            if !buffer.IsEmpty { writing.Value?.Marker?.MarkDispatched() }
        }

        public override func Write(buffer []uint8, offset int32, count int32) ->
            Write(ReadOnlySpan[uint8](buffer, offset, count))

        protected override func Dispose(disposing bool) {
            if disposing { inner.Dispose() }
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
