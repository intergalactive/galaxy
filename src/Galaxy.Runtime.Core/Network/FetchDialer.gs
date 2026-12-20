package Galaxy.Runtime.Core

import System
import System.IO
import System.Net
import System.Net.Http
import System.Net.Sockets
import System.Threading
import System.Threading.Tasks

internal sealed class FetchDialer(admission NetworkAdmission, trust FetchTrustRoots,
                                  resolve Func[string, CancellationToken, Task[[]IPAddress]],
                                  dial Func[[]IPAddress, int32, CancellationToken, ValueTask[Stream]]) {
    private let pinsKey HttpRequestOptionsKey[[]IPAddress] = HttpRequestOptionsKey[[]IPAddress]("Galaxy.Fetch.Pins")

    internal func AttachPins(message HttpRequestMessage, addresses []IPAddress) { message.Options.Set(pinsKey, addresses) }

    internal func Build(key FetchClientKey) HttpMessageInvoker {
        let handler = SocketsHttpHandler{
            AllowAutoRedirect: false, UseCookies: false, ConnectTimeout: key.ConnectTimeout,
            PooledConnectionIdleTimeout: key.IdleTimeout, MaxResponseDrainSize: 0,
            UseProxy: key.Proxy != nil, ConnectCallback: ConnectAsync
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

    private func ConnectAsync(context SocketsHttpConnectionContext, cancellation CancellationToken) ValueTask[Stream] {
        let request = context.InitialRequestMessage
        let pins = if request.Options.TryGetValue(pinsKey, out let pinned) { pinned } else { Array.Empty[IPAddress]() }
        return ConnectAsync(request.RequestUri!!, context.DnsEndPoint, pins, cancellation)
    }

    internal async func ConnectAsync(target Uri, endpoint DnsEndPoint, pins []IPAddress,
                                    cancellation CancellationToken) ValueTask[Stream] {
        admission.Demand(target)
        let host = NetworkAdmission.Normalize(endpoint.Host)
        let addresses = if pins.Length != 0 { pins }
            else if host == "localhost" { []IPAddress{IPAddress.IPv6Loopback, IPAddress.Loopback} }
            else if IPAddress.TryParse(host, out let literal) { []IPAddress{literal} }
            else { await resolve(host, cancellation).ConfigureAwait(false) }
        return await dial(addresses, endpoint.Port, cancellation).ConfigureAwait(false)
    }

    shared {
        internal func Resolve(host string, cancellation CancellationToken) Task[[]IPAddress] ->
            Dns.GetHostAddressesAsync(host, cancellation)

        internal async func DialAsync(addresses []IPAddress, port int32, cancellation CancellationToken) ValueTask[Stream] {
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
