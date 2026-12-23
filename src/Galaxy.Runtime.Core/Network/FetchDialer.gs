package Galaxy.Runtime.Core

import System
import System.IO
import System.Net
import System.Net.Http
import System.Net.Sockets
import System.Threading
import System.Threading.Tasks

internal sealed class FetchDialer(admission NetworkAdmission, trust FetchTrustRoots,
                                  resolve Func[string, CancellationToken, Task[[]IPAddress]]? = nil,
                                  dial Func[[]IPAddress, int32, CancellationToken, ValueTask[Stream]]? = nil,
                                  shutdown CancellationToken = default(CancellationToken)) {
    private let pinsKey HttpRequestOptionsKey[[]IPAddress] = HttpRequestOptionsKey[[]IPAddress]("Galaxy.Fetch.Pins")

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
        if key.NetworkingId != nil { handler.ActivityHeadersPropagator = nil }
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

        private async func DialAsync(addresses []IPAddress, port int32, cancellation CancellationToken) ValueTask[Stream] {
            let socket = Socket(SocketType.Stream, ProtocolType.Tcp)
            try {
                let connecting = socket.ConnectAsync(addresses, port, cancellation)
                await connecting.ConfigureAwait(false)
                return NetworkStream(socket, ownsSocket: true)
            } catch (Exception) {
                socket.Dispose()
                rethrow
            }
        }
    }
}
