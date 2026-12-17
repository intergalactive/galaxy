package Spike.S10.Tests

import System
import System.Net
import System.Net.Http
import System.Security.Authentication
import System.Threading.Tasks
import Xunit

public class UpgradeTests {
    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func OriginRequiresExactPortAndProtocolIsMandatory(form string) Task {
        let args = []string{"--ws-allowed-origin", "https://client.example:9443",
                            "--ws-allowed-origin", "https://other.example:443"}
        using let server = await Server.Start(form, args, nil, "Trace")
        let protocol = "galaxy.jsonrpc.v1"
        for headers in []string{
            "Origin: https://other.example:9443\r\n",
            "Origin: https://client.example:8443\r\n",
            "Origin: http://client.example:9443\r\n",
            "Origin: https://client.example:9443\r\nOrigin: https://other.example\r\n",
            "Origin: null\r\n"
        } {
            using let peer = WirePeer(server.Url, SslProtocols.Tls12)
            let denied = peer.Upgrade(headers, protocol, "/")
            Assert.StartsWith("HTTP/1.1 403 ", denied, StringComparison.Ordinal)
            Assert.Contains("Connection: close\r\n", denied, StringComparison.OrdinalIgnoreCase)
            peer.ExpectTransportClose()
        }
        using let allowed = WirePeer(server.Url, SslProtocols.Tls12)
        let accepted = allowed.Upgrade("Origin: HtTpS://CLIENT.Example:9443\r\n", protocol, "/")
        Assert.StartsWith("HTTP/1.1 101 ", accepted, StringComparison.Ordinal)
        using let defaultPort = WirePeer(server.Url, SslProtocols.Tls12)
        let explicit = defaultPort.Upgrade("Origin: https://other.example:443\r\n", protocol, "/")
        Assert.StartsWith("HTTP/1.1 101 ", explicit, StringComparison.Ordinal)
        using let absent = WirePeer(server.Url, SslProtocols.Tls12)
        absent.Connect()
        using let wrong = WirePeer(server.Url, SslProtocols.Tls12)
        Assert.StartsWith("HTTP/1.1 400 ", wrong.Upgrade("", "other", "/"), StringComparison.Ordinal)
    }

    @Theory
    @InlineData("jit", "Trace")
    @InlineData("jit", "Debug")
    @InlineData("jit", "Information")
    @InlineData("aot", "Trace")
    @InlineData("aot", "Debug")
    @InlineData("aot", "Information")
    public async func LogsNeverIncludeRequestTarget(form string, level string) Task {
        using let server = await Server.Start(form, []string{}, nil, level)
        let canary = Guid.NewGuid().ToString("N")
        let path = "/?token=$canary"
        using let handler = HttpClientHandler()
        handler.ServerCertificateCustomValidationCallback = (_, _, _, _) -> true
        handler.UseProxy = false
        using let http = HttpClient(handler)
        using let response = await http.GetAsync(Uri(server.Url, path))
        Assert.Equal(HttpStatusCode.OK, response.StatusCode)
        using let missing = await http.GetAsync(Uri(server.Url, "/$canary"))
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode)
        using let denied = WirePeer(server.Url, SslProtocols.Tls12)
        let refusal = denied.Upgrade("Origin: https://client.example\r\n", "galaxy.jsonrpc.v1", path)
        Assert.StartsWith("HTTP/1.1 403 ", refusal, StringComparison.Ordinal)
        using let peer = WirePeer(server.Url, SslProtocols.Tls12)
        let response101 = peer.Upgrade("", "galaxy.jsonrpc.v1", path)
        Assert.StartsWith("HTTP/1.1 101 ", response101, StringComparison.Ordinal)
        peer.Send(8)
        peer.ExpectFrame(8)
        let logs = await server.StopAndReadLogs()
        Assert.DoesNotContain(canary, logs, StringComparison.Ordinal)
    }
}
