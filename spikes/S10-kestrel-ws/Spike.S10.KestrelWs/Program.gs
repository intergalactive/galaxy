package Spike.S10.KestrelWs

import Galaxy.Base.Time
import Microsoft.AspNetCore.Builder
import Microsoft.AspNetCore.Hosting
import Microsoft.AspNetCore.Http
import Microsoft.AspNetCore.Http.Features
import Microsoft.AspNetCore.Server.Kestrel.Core
import Microsoft.AspNetCore.Server.Kestrel.Https
import Microsoft.Extensions.Hosting
import Microsoft.Extensions.Logging
import System
import System.Linq
import System.Net
import System.Net.WebSockets
import System.Security.Authentication
import System.Threading
import System.Threading.Tasks

func RunKestrelSpike(args []string) {
    using let runtime = RuntimeClock.CreateForProcess()
    let options = Options(args)
    using let certificate = Certificate(options, runtime.Clock)
    let builder = WebApplication.CreateSlimBuilder()
    // Framework request diagnostics include the raw request target, even for failed upgrades.
    let _ = builder.Logging.ClearProviders()
    let _ = builder.WebHost.ConfigureKestrel((server KestrelServerOptions) -> {
        server.Listen(IPAddress.Loopback, 0, (endpoint ListenOptions) -> {
            endpoint.Protocols = HttpProtocols.Http1
            let _ = endpoint.UseHttps((tls HttpsConnectionAdapterOptions) -> {
                tls.ServerCertificate = certificate.Leaf
                tls.ServerCertificateChain = certificate.Chain
                tls.ClientCertificateMode = ClientCertificateMode.NoCertificate
                tls.SslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13
            })
        })
    })
    let app = builder.Build()
    let ws = WebSocketOptions()
    if options.Probe {
        ws.KeepAliveInterval = TimeSpan.FromSeconds(2)
        ws.KeepAliveTimeout = TimeSpan.FromSeconds(2)
    } else {
        ws.KeepAliveInterval = Timeout.InfiniteTimeSpan
        let _ = app.Use((context HttpContext, next RequestDelegate) -> {
            let upgrade = context.Features.Get[IHttpUpgradeFeature]()
            if upgrade != nil && upgrade.IsUpgradableRequest {
                context.Features.Set[IHttpUpgradeFeature](IdleUpgrade(upgrade, context, runtime.Clock))
            }
            return next(context)
        })
    }
    let _ = app.UseWebSockets(ws)
    RunExtensions.Run(app, (context HttpContext) -> Handle(context, options))
    app.StartAsync().GetAwaiter().GetResult()
    Console.WriteLine(app.Urls.Single())
    app.WaitForShutdownAsync().GetAwaiter().GetResult()
}

async func Handle(context HttpContext, options Options) Task {
    let request = context.Request
    let path = request.Path.Value
    let upgrade = request.Headers.ContainsKey("Upgrade")
    if upgrade && request.Headers.TryGetValue("Origin", out let origin) &&
       (origin.Count != 1 || !options.Allows(origin.ToString())) {
        context.Response.Headers.Connection = "close"
        context.Response.StatusCode = 403
        return
    }
    if !HttpMethods.IsGet(request.Method) || (path != "/" && path != "/health") {
        context.Response.StatusCode = 404
        return
    }
    if path == "/health" || !upgrade {
        context.Response.StatusCode = 200
        return
    }
    let protocol = "galaxy.jsonrpc.v1"
    if !context.WebSockets.IsWebSocketRequest ||
       !context.WebSockets.WebSocketRequestedProtocols.Contains(protocol) {
        context.Response.StatusCode = 400
        return
    }
    let feature = context.Features.Get[IHttpUpgradeFeature]()
    using let socket = await context.WebSockets.AcceptWebSocketAsync(protocol)
    try {
        let status = await Echo(socket, context.RequestAborted)
        if feature is IdleUpgrade idle {
            idle.StopPings()
        }
        await socket.CloseOutputAsync(status, nil, context.RequestAborted)
    } catch (WebSocketException) {
        socket.Abort()
    } catch (OperationCanceledException) {
        socket.Abort()
    }
}

async func Echo(socket WebSocket, cancelled CancellationToken) Task[WebSocketCloseStatus] {
    // Reserve one extra byte so a final empty continuation at the limit is valid.
    let buffer = [65537]uint8
    var length = 0
    for {
        let part = await socket.ReceiveAsync(ArraySegment[uint8](buffer, length, buffer.Length - length), cancelled)
        if part.MessageType == WebSocketMessageType.Close {
            return WebSocketCloseStatus.NormalClosure
        }
        if part.MessageType != WebSocketMessageType.Text {
            return WebSocketCloseStatus.InvalidMessageType
        }
        length += part.Count
        if length == buffer.Length {
            return WebSocketCloseStatus.MessageTooBig
        }
        if part.EndOfMessage {
            await socket.SendAsync(ArraySegment[uint8](buffer, 0, length), WebSocketMessageType.Text, true, cancelled)
            length = 0
        }
    }
}
