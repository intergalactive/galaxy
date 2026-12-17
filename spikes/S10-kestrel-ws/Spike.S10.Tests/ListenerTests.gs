package Spike.S10.Tests

import Galaxy.Base.Time
import Galaxy.Testing.Common
import System
import System.IO
import System.Linq
import System.Net
import System.Net.Http
import System.Net.WebSockets
import System.Security.Authentication
import System.Security.Cryptography
import System.Security.Cryptography.X509Certificates
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

public class ListenerTests {
    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func GeneratedCertificateServesHealthAndOrderedEcho(form string) Task {
        using let server = await Server.Start(form, []string{}, nil, "Trace")
        await VerifyListener(server.Url, nil)
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func PemChainServesHealthAndOrderedEcho(form string) Task {
        using let files = PemFiles()
        using let server = await Server.Start(form, files.Args, nil, "Trace")
        await VerifyListener(server.Url, files)
    }

    private async func VerifyListener(url Uri, files PemFiles?) Task {
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(60))
        let token = deadline.Token
        using let handler = HttpClientHandler()
        handler.UseProxy = false
        handler.ServerCertificateCustomValidationCallback = (_, cert, chain, _) -> {
            if let pem = files {
                return cert != nil && cert.Thumbprint == pem.Leaf && chain != nil &&
                       chain.ChainElements.Count >= 2 && chain.ChainElements[1].Certificate.Thumbprint == pem.Issuer
            }
            return cert != nil && cert.Subject == "CN=galaxy-${Dns.GetHostName()}"
        }
        using let http = HttpClient(handler)
        using let response = await http.GetAsync(Uri(url, "/health"), token)
        Assert.Equal(HttpStatusCode.OK, response.StatusCode)

        using let socket = ClientWebSocket()
        socket.Options.RemoteCertificateValidationCallback = (_, cert, _, _) -> {
            return cert != nil && (files == nil || cert.GetCertHashString() == files.Leaf)
        }
        socket.Options.AddSubProtocol("galaxy.jsonrpc.v1")
        await socket.ConnectAsync(Uri("wss://${url.Authority}/"), token)
        Assert.Equal("galaxy.jsonrpc.v1", socket.SubProtocol)
        let buffer = [4096]uint8
        let sent = [10]string
        for i in 0 ... 1000 {
            let message = "{\"jsonrpc\":\"2.0\",\"method\":\"echo\",\"id\":$i,\"params\":[\"λ\"]}"
            sent[i % sent.Length] = message
            let bytes = Encoding.UTF8.GetBytes(message)
            if i % sent.Length == 0 {
                // Split inside the two-byte UTF-8 character.
                let split = bytes.Length - 4
                await socket.SendAsync(ArraySegment[uint8](bytes, 0, split), WebSocketMessageType.Text, false, token)
                await socket.SendAsync(ArraySegment[uint8](bytes, split, bytes.Length - split), WebSocketMessageType.Text, true, token)
            } else {
                await socket.SendAsync(ArraySegment[uint8](bytes), WebSocketMessageType.Text, true, token)
            }
            if (i + 1) % sent.Length == 0 {
                for expected in sent {
                    let actual = await ReadMessage(socket, buffer, token)
                    Assert.Equal(expected, actual)
                }
            }
        }
        await socket.CloseAsync(WebSocketCloseStatus.NormalClosure, nil, token)
    }

    private async func ReadMessage(socket ClientWebSocket, buffer []uint8, token CancellationToken) Task[string] {
        var length = 0
        for {
            let part = await socket.ReceiveAsync(ArraySegment[uint8](buffer, length, buffer.Length - length), token)
            Assert.Equal(WebSocketMessageType.Text, part.MessageType)
            length += part.Count
            if part.EndOfMessage {
                return Encoding.UTF8.GetString(buffer, 0, length)
            }
            Assert.True(length < buffer.Length)
        }
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func SelfSignedP256UsesInjectedClockAndAllNames(form string) Task {
        let clock = ManualTimeProvider(DateTimeOffset(2031, 4, 7, 11, 12, 13, TimeSpan.Zero))
        let args = []string{"--public-url", "https://external.example:8443/service"}
        using let server = await Server.Start(form, args, clock, "Trace")
        using let peer = WirePeer(server.Url, SslProtocols.Tls12)
        let certificate = cast[X509Certificate2](peer.Tls.RemoteCertificate!!)
        let now = clock.GetUtcNow().UtcDateTime
        Assert.Equal(now, certificate.NotBefore.ToUniversalTime())
        Assert.Equal(now.AddDays(397), certificate.NotAfter.ToUniversalTime())
        Assert.Equal("CN=galaxy-${Dns.GetHostName()}", certificate.Subject)
        Assert.Equal(certificate.Subject, certificate.Issuer)
        using let key = certificate.GetECDsaPublicKey()!!
        Assert.Equal(256, key.KeySize)
        Assert.Equal(ECCurve.NamedCurves.nistP256.Oid.Value, key.ExportParameters(false).Curve.Oid.Value)
        let san = cast[X509SubjectAlternativeNameExtension](certificate.Extensions["2.5.29.17"]!!)
        let dnsNames = san.EnumerateDnsNames().ToArray()
        let addresses = san.EnumerateIPAddresses().ToArray()
        Assert.Contains("localhost", dnsNames)
        Assert.Contains(Dns.GetHostName(), dnsNames)
        Assert.Contains("external.example", dnsNames)
        Assert.Contains(IPAddress.Loopback, addresses)
        Assert.Contains(IPAddress.IPv6Loopback, addresses)
        Assert.Contains(IPAddress.Parse(server.Url.Host), addresses)
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func RequiresTls12AndSupportsTls13(form string) Task {
        using let server = await Server.Start(form, []string{}, nil, "Trace")
        VerifyTls(server.Url, SslProtocols.Tls12)
        try {
            using let legacy = WirePeer(server.Url, SslProtocols.Tls11)
            Assert.Fail("TLS 1.1 negotiated")
        } catch (AuthenticationException) {
        } catch (IOException) { }

        if !OperatingSystem.IsMacOS() {
            VerifyTls(server.Url, SslProtocols.Tls13)
            return
        }
        // The backend switch is process-wide and cached on first TLS use.
        using let network = await Server.Start(form, []string{}, nil, "Trace", true)
        let client = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        client.Arguments.Add(typeof(ListenerTests).Assembly.Location)
        client.Arguments.Add(network.Url.Port.ToString())
        client.EnvironmentVariables[Server.NetworkFrameworkSwitch] = "1"
        client.Timeout = TimeSpan.FromSeconds(25)
        let result = await ChildProcessRunner.RunAsync(client)
        Assert.False(result.TimedOut)
        Assert.True(result.ExitCode == 0, result.StderrUtf8)
        Assert.Contains("TLS 1.3 upgraded", result.StdoutUtf8, StringComparison.Ordinal)
    }
}

func VerifyTls(url Uri, version SslProtocols) {
    using let peer = WirePeer(url, version)
    VerifyTlsPeer(peer, version)
}

func VerifyTlsPeer(peer WirePeer, version SslProtocols) {
    Assert.Equal(version, peer.Tls.SslProtocol)
    Assert.False(peer.Tls.IsMutuallyAuthenticated)
    peer.Connect()
}

func Main(args []string) {
    let port = int32.Parse(args[0])
    let url = Uri("https://127.0.0.1:$port")
    // In .NET 11.0.1, SafeDeleteNwContext's transport read loop can read and drop an
    // early ClientHello if it runs before Network.framework's async FramerStart callback
    // populates _framerHandle, stalling until timeout or EOF. Give the server framer a
    // brief head start and bound-retry transient handshake timeout/EOF failures.
    for attempt in 0 ... 4 {
        try {
            let preHandshakeDelayMs = if attempt == 0 { 50 } else { 150 }
            using let peer = WirePeer(url, SslProtocols.Tls13, 3000, preHandshakeDelayMs)
            VerifyTlsPeer(peer, SslProtocols.Tls13)
            Console.WriteLine("TLS 1.3 upgraded")
            return
        } catch (IOException) {
            if attempt == 3 {
                rethrow
            }
            Thread.Sleep(150)
        } catch (OperationCanceledException) {
            if attempt == 3 {
                rethrow
            }
            Thread.Sleep(150)
        }
    }
}
