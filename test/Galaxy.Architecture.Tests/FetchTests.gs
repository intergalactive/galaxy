package Galaxy.Architecture.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.IO
import System.Net
import System.Net.Http
import System.Net.Security
import System.Net.Sockets
import System.Security.Authentication
import System.Security.Cryptography
import System.Security.Cryptography.X509Certificates
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

public class FetchTests {
    private const Ok string = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"

    @Fact
    public func RevocationPolicyDoesNotDownloadOrIgnoreKnownRevocation() {
        let trust = FetchTrustRoots(_ -> nil, _ -> {})
        let options = SslClientAuthenticationOptions()
        trust.Configure(options)
        let policy = options.CertificateChainPolicy!!
        Assert.True(policy.DisableCertificateDownloads)
        Assert.Equal(if OperatingSystem.IsMacOS() { X509RevocationMode.NoCheck } else { X509RevocationMode.Offline },
            policy.RevocationMode)
        Assert.Equal(X509VerificationFlags.IgnoreEndRevocationUnknown | X509VerificationFlags.IgnoreCertificateAuthorityRevocationUnknown |
            X509VerificationFlags.IgnoreRootRevocationUnknown, policy.VerificationFlags)
        let unknown = X509ChainStatusFlags.RevocationStatusUnknown | X509ChainStatusFlags.OfflineRevocation
        Assert.False(trust.HasKnownRevocation([]X509ChainStatus{X509ChainStatus{Status: unknown}}))
        Assert.True(trust.HasKnownRevocation([]X509ChainStatus{
            X509ChainStatus{Status: unknown}, X509ChainStatus{Status: unknown | X509ChainStatusFlags.Revoked}
        }))
    }

    @Fact
    public async func OfflineGatesRequestsRedirectsAndRedialsBeforeResolutionOrProxy() Task {
        let launch = LaunchConfiguration(offline: true, proxyMode: ProxyMode.Ambient)
        let url = Uri("https://remote.invalid/resource")
        var dns = 0
        var dials = 0
        let resolve Func[string, CancellationToken, Task[[]IPAddress]] = (_, _) -> {
            let _ = Interlocked.Increment(ref dns)
            throw InvalidOperationException("Unexpected DNS query.")
        }
        let dial Func[[]IPAddress, int32, CancellationToken, ValueTask[Stream]] = (ips, port, token) -> {
            let _ = Interlocked.Increment(ref dials)
            Assert.All(ips, address -> Assert.True(IPAddress.IsLoopback(address)))
            return DialLoopbackAsync(ips, port, token)
        }
        let read Func[string, string?] = key -> if key == "HTTPS_PROXY" { "http://proxy.invalid:9" } else { nil }
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let token = watchdog.Token
        using let fetch = EngineFetch(launch, TimeProvider.System, read, _ -> {}, resolve, dial,
            proxyResolver: (_, _) -> { throw InvalidOperationException("Unexpected proxy lookup.") })
        let refusal = await Assert.ThrowsAsync[OfflineRequestRefusal](() -> fetch.OpenAsync(FetchRequest(url), token))
        Assert.Equal("remote.invalid", refusal.Target)
        Assert.Equal(0, dials)
        using let listener = Listen()
        let server = ServeAsync(listener, []string{Ok,
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: ${url.AbsoluteUri}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"}, token)
        let local = LocalUrl(listener)
        let result = await fetch.SendAsync(FetchRequest(local), token)
        Assert.Equal("ok", Encoding.ASCII.GetString(result.Body))
        let redirected = await Assert.ThrowsAsync[OfflineRequestRefusal](() -> fetch.OpenAsync(FetchRequest(local), token))
        Assert.Equal(refusal.Target, redirected.Target)
        await server
        let adapter = FetchDialer(fetch.Admission, FetchTrustRoots(read, _ -> {}), resolve, dial)
        let redial = await Assert.ThrowsAsync[OfflineRequestRefusal](() -> adapter.ConnectAsync(url,
            DnsEndPoint(url.Host, url.Port), Array.Empty[IPAddress](), token).AsTask())
        Assert.Equal(refusal.Target, redial.Target)
        Assert.Equal(0, dns)
        Assert.Equal(2, dials)
    }

    @Fact
    public async func ExpiredConnectionResolvesTheSameAbsoluteNameAgain() Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let listener = Listen()
        let url = Uri("http://absolute.invalid.:${IPEndPoint(listener.LocalEndpoint).Port}/")
        let queried = List[string]()
        let admission = NetworkAdmission(LaunchConfiguration(offline: true, offlineAllowedHosts: []string{"absolute.invalid"}))
        let dialer = FetchDialer(admission, FetchTrustRoots(_ -> nil, _ -> {}),
            (host, _) -> {
                queried.Add(host)
                return Task.FromResult([]IPAddress{IPAddress.Loopback})
            }, DialLoopbackAsync)
        using let client = dialer.Build(FetchClientKey(nil, TimeSpan.FromSeconds(10), Timeout.InfiniteTimeSpan, TimeSpan.Zero))
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let first = ServeAsync(listener, []string{"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"}, watchdog.Token, release.Task)
        try {
            using let initial = HttpRequestMessage(HttpMethod.Get, url)
            using let response = await client.SendAsync(initial, watchdog.Token)
            Assert.Equal("ok", await response.Content.ReadAsStringAsync(watchdog.Token))
            let second = ServeAsync(listener, []string{Ok}, watchdog.Token)
            using let next = HttpRequestMessage(HttpMethod.Get, url)
            using let secondResponse = await client.SendAsync(next, watchdog.Token)
            Assert.Equal("ok", await secondResponse.Content.ReadAsStringAsync(watchdog.Token))
            await second
            Assert.Equal([]string{"absolute.invalid.", "absolute.invalid."}, queried.ToArray())
        } finally {
            release.TrySetResult()
            await first
        }
    }

    @Theory
    @InlineData("X-Example", "value\r\nX-Injected: yes")
    @InlineData("X-Example", "value\n")
    @InlineData("X-Example", "value\0")
    @InlineData("X-Example", "\u001f")
    @InlineData("X-Example", "\u007f")
    @InlineData("Content-Length", "0")
    @InlineData("transfer-encoding", "chunked")
    @InlineData("Connection", "close")
    @InlineData("Trailer", "Content-Length")
    @InlineData("X-Example:", "value")
    public async func InvalidOrTransportHeadersNeverDial(name string, value string) Task {
        using let listener = Listen()
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), TimeProvider.System, _ -> nil, _ -> {},
            dial: (_, _, _) -> { throw InvalidOperationException("Unexpected dial.") })
        let request = FetchRequest(LocalUrl(listener))
        request.Headers = []FetchHeader{FetchHeader(name, value)}
        let _ = await Assert.ThrowsAsync[ArgumentException](() -> fetch.OpenAsync(request, CancellationToken.None))
    }

    @Theory
    @InlineData(307, false)
    @InlineData(308, true)
    @InlineData(303, false)
    public async func CrossOriginRedirectFiltersHeadersAndOnlyReplaysBodiesByOptIn(status int32, allowReplay bool) Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let token = watchdog.Token
        using let first = Listen()
        using let second = Listen()
        let redirect = "HTTP/1.1 $status Redirect\r\nLocation: ${LocalUrl(second).AbsoluteUri}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        let observed = List[string]()
        let source = ServeAsync(first, []string{redirect}, token, observe: lines -> observed.AddRange(lines), expectedBody: "payload")
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), TimeProvider.System, _ -> nil, _ -> {})
        let request = FetchRequest(LocalUrl(first))
        request.Method = HttpMethod.Post
        request.Body = Encoding.ASCII.GetBytes("payload").AsMemory()
        request.AllowCrossOriginBodyReplay = allowReplay
        request.Headers = []FetchHeader{FetchHeader("Accept", "text/plain"),
            FetchHeader("X-Api-Key", "fixture-key"), FetchHeader("Authorization", "Bearer fixture-token"),
            FetchHeader("Cookie", "fixture=yes"), FetchHeader("X-Tabbed", "one\ttwo")}
        if status == 307 {
            let failure = await Assert.ThrowsAsync[HttpRequestException](() -> fetch.OpenAsync(request, token))
            Assert.Contains("cannot replay a body", failure.Message)
            Assert.False(second.Pending())
        } else {
            let forwarded = List[string]()
            let destination = ServeAsync(second, []string{Ok}, token, observe: lines -> forwarded.AddRange(lines),
                expectedBody: if allowReplay { "payload" } else { nil })
            let response = await fetch.SendAsync(request, token)
            Assert.Equal(200, response.Status)
            await destination
            Assert.StartsWith(if allowReplay { "POST " } else { "GET " }, forwarded[0])
            Assert.Contains("Accept: text/plain", forwarded)
            Assert.DoesNotContain(forwarded, line -> line.Contains("fixture-") || line.Contains("fixture=yes") ||
                line.StartsWith("X-Tabbed:", StringComparison.OrdinalIgnoreCase))
            if !allowReplay { Assert.DoesNotContain(forwarded, line -> line.StartsWith("Content-Length:")) }
        }
        await source
        Assert.Contains("X-Api-Key: fixture-key", observed)
        Assert.Contains("X-Tabbed: one\ttwo", observed)
    }

    @Theory
    @InlineData("http://[::ffff:127.0.0.2]/", true)
    @InlineData("https://bücher.example:444/", true)
    @InlineData("https://BÜCHER.example/", false)
    @InlineData("https://sub.xn--bcher-kva.example:444/", false)
    public func AllowListMatchesNormalizedHostAndOptionalPort(target string, allowed bool) {
        let admission = NetworkAdmission(LaunchConfiguration(offline: true, offlineAllowedHosts: []string{"xn--bcher-kva.example:444"}))
        if allowed { admission.Demand(Uri(target)) }
        else { let _ = Assert.Throws[OfflineRequestRefusal](() -> admission.Demand(Uri(target))) }
        NetworkAdmission(LaunchConfiguration()).Demand(Uri(target))
    }

    @Fact
    public async func RedirectLimitStopsBeforeTheTwentySecondRequest() Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let listener = Listen()
        let replies = [21]string
        Array.Fill(replies, "HTTP/1.1 307 Temporary Redirect\r\nLocation: /again\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        let server = ServeAsync(listener, replies, watchdog.Token)
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), TimeProvider.System, _ -> nil, _ -> {})
        // This listener is IPv4-only. Do not incur an IPv6 refusal for every hop on Windows.
        let url = Uri("http://${listener.LocalEndpoint}/")
        let failure = await Assert.ThrowsAsync[HttpRequestException](() ->
            fetch.OpenAsync(FetchRequest(url), watchdog.Token))
        Assert.Contains("redirect limit", failure.Message)
        await server
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func PendingBodyReadDistinguishesIdleTimeoutFromRequestCancellation(cancel bool) Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let listener = Listen()
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let server = ServeAsync(listener, []string{"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n"}, watchdog.Token, release.Task)
        let clock = ManualTimeProvider()
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), clock, _ -> nil, _ -> {})
        try {
            let request = FetchRequest(LocalUrl(listener))
            request.ReadTimeoutMs = 20
            request.RequestId = 12L
            using let response = await fetch.OpenAsync(request, watchdog.Token)
            let pending = response.ReadAsync(([1]uint8).AsMemory(), watchdog.Token).AsTask()
            if cancel {
                await fetch.CancelAsync(12L)
                let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> pending)
            } else {
                clock.Advance(TimeSpan.FromMilliseconds(20))
                let _ = await Assert.ThrowsAsync[TimeoutException](() -> pending)
            }
        } finally {
            release.TrySetResult()
            await server
        }
    }

    @Fact
    public async func PoolBuildsOnceForConcurrentRentersAndEvictsLeastRecentlyUsed() Task {
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var built = 0
        using let pool = FetchClientPool(_ -> {
            let _ = Interlocked.Increment(ref built)
            return HttpMessageInvoker(FixtureHandler())
        })
        let first = Key(0)
        let concurrent = [8]Task[HttpMessageInvoker]
        for i in 0 ... concurrent.Length { concurrent[i] = RentAfterAsync(release.Task, pool, first) }
        release.SetResult()
        let clients = await Task.WhenAll(concurrent)
        Assert.All(clients, client -> Assert.Same(clients[0], client))
        Assert.Equal(1, built)
        using let second = pool.Rent(Key(1), false)
        for i in 2 ... 64 { using let entry = pool.Rent(Key(i), false) }
        using let touched = pool.Rent(first, false)
        using let extra = pool.Rent(Key(64), false)
        using let stillCached = pool.Rent(first, false)
        using let replaced = pool.Rent(Key(1), false)
        Assert.Same(touched.Client, stillCached.Client)
        Assert.NotSame(second.Client, replaced.Client)
        Assert.Equal(66, built)
    }

    @Fact
    public async func TlsEnforcesUrlAuthorityAndExplicitRootsWithARealPeer() Task {
        using let key = ECDsa.Create(ECCurve.NamedCurves.nistP256)
        using let leafKey = ECDsa.Create(ECCurve.NamedCurves.nistP256)
        let now = DateTimeOffset.UtcNow
        let issuer = CertificateRequest("CN=Fixture Root", key, HashAlgorithmName.SHA256)
        issuer.CertificateExtensions.Add(X509BasicConstraintsExtension(true, false, 0, true))
        issuer.CertificateExtensions.Add(X509KeyUsageExtension(X509KeyUsageFlags.KeyCertSign, true))
        using let root = issuer.CreateSelfSigned(now.AddDays(-1), now.AddDays(2))
        let server = CertificateRequest("CN=localhost", leafKey, HashAlgorithmName.SHA256)
        let san = SubjectAlternativeNameBuilder()
        san.AddDnsName("localhost")
        server.CertificateExtensions.Add(san.Build())
        using let issued = server.Create(root, now.AddHours(-1), now.AddDays(1), []uint8{1})
        using let withKey = issued.CopyWithPrivateKey(leafKey)
        // Schannel needs a key it can open outside the test process.
        using let certificate = X509CertificateLoader.LoadPkcs12(withKey.Export(X509ContentType.Pfx), nil)
        let path = Path.Combine(AppContext.BaseDirectory, "fixture-${Guid.NewGuid():N}.pem")
        File.WriteAllText(path, root.ExportCertificatePem())
        try {
            using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
            let launch = LaunchConfiguration(offline: true)
            for variable in []string{"NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"} {
                using let listener = Listen()
                let serve = ServeAsync(listener, []string{Ok}, watchdog.Token, certificate: certificate)
                using let fetch = EngineFetch(launch, TimeProvider.System, keyName ->
                    if keyName == variable { path } else if keyName == "HTTPS_PROXY" { "http://proxy.invalid:9" } else { nil },
                    keyName -> { throw InvalidOperationException(keyName) }, dial: DialLoopbackAsync)
                let url = LocalUrl(listener, "https")
                let request = FetchRequest(url)
                request.Headers = []FetchHeader{FetchHeader("Host", url.Authority)}
                let sending = fetch.SendAsync(request, watchdog.Token)
                await Task.WhenAll(serve, sending)
                let result = await sending
                Assert.Equal(200, result.Status)
                let mismatch = FetchRequest(Uri("https://127.0.0.1:${url.Port}/"))
                mismatch.Headers = request.Headers
                let failure = await Assert.ThrowsAsync[ArgumentException](() -> fetch.OpenAsync(mismatch, watchdog.Token))
                Assert.Contains("HTTPS Host", failure.Message)
                Assert.False(listener.Pending())
            }
            await AssertDowngradesNeverDialAsync(certificate, path, watchdog.Token)
            let unrelated = CertificateRequest("CN=Unrelated Root", leafKey, HashAlgorithmName.SHA256)
            using let unrelatedRoot = unrelated.CreateSelfSigned(now.AddDays(-1), now.AddDays(2))
            File.WriteAllText(path, unrelatedRoot.ExportCertificatePem())
            let systemOverride = FetchTrustRoots(name -> if name == "SSL_CERT_FILE" { path } else { nil }, _ -> {})
            await ProbeIsolatedTrustAsync(FetchTrustRoots(_ -> nil, _ -> {}), root, certificate, true, watchdog.Token)
            await ProbeIsolatedTrustAsync(systemOverride, root, certificate, false, watchdog.Token)
            let deny = Convert.ToHexString(SHA256.HashData(root.PublicKey.ExportSubjectPublicKeyInfo()))
            await ProbeIsolatedTrustAsync(FetchTrustRoots(_ -> nil, _ -> {}, deny), root, certificate, false, watchdog.Token)
        } finally {
            File.Delete(path)
        }
    }

    private async func AssertDowngradesNeverDialAsync(certificate X509Certificate2, path string, token CancellationToken) Task {
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), TimeProvider.System,
            key -> if key == "SSL_CERT_FILE" { path } else { nil }, key -> { throw InvalidOperationException(key) },
            dial: DialLoopbackAsync)
        for (status, withBody) in [](int32, bool){(307, true), (308, true), (303, false)} {
            using let source = Listen()
            using let plaintext = Listen()
            let redirect = "HTTP/1.1 $status Redirect\r\nLocation: ${LocalUrl(plaintext).AbsoluteUri}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            let payload = if withBody { "payload" } else { nil }
            let peer = ServeAsync(source, []string{redirect}, token, certificate: certificate, expectedBody: payload)
            let request = FetchRequest(LocalUrl(source, "https"))
            if payload != nil {
                request.Method = HttpMethod.Post
                request.Body = Encoding.ASCII.GetBytes(payload).AsMemory()
            }
            request.AllowCrossOriginBodyReplay = withBody
            let failure = await Assert.ThrowsAsync[HttpRequestException](() -> fetch.OpenAsync(request, token))
            Assert.Contains("HTTPS-to-HTTP redirect refused.", failure.Message)
            Assert.False(plaintext.Pending())
            await peer
        }
    }

    private async func ProbeIsolatedTrustAsync(trust FetchTrustRoots, platformRoot X509Certificate2,
                                               certificate X509Certificate2, accepted bool, token CancellationToken) Task {
        using let listener = Listen()
        let peer = ServeAsync(listener, []string{Ok}, token, certificate: certificate)
        let options = SslClientAuthenticationOptions()
        trust.Configure(options)
        // Let the platform TLS stack build its chain using a store scoped to this handshake.
        let platformPolicy = options.CertificateChainPolicy!!
        platformPolicy.TrustMode = X509ChainTrustMode.CustomRootTrust
        let _ = platformPolicy.CustomTrustStore.Add(platformRoot)
        using let client = HttpClient(SocketsHttpHandler{
            UseProxy: false, SslOptions: options,
            ConnectCallback: (context, cancellation) -> DialLoopbackAsync(
                []IPAddress{IPAddress.Loopback}, context.DnsEndPoint.Port, cancellation)
        })
        let url = LocalUrl(listener, "https")
        if accepted {
            using let response = await client.GetAsync(url, token)
            Assert.Equal(HttpStatusCode.OK, response.StatusCode)
            await peer
        } else {
            let failure = await Assert.ThrowsAsync[HttpRequestException](() -> client.GetAsync(url, token))
            let _ = Assert.IsType[AuthenticationException](failure.InnerException)
            try { await peer }
            catch (AuthenticationException) {}
            catch (IOException) {}
        }
    }

    @Fact
    public func EmSignRootIsDeniedEvenWhenPlatformReportsTrust() {
        // Public root from the curl CA extract (2025-02-25).
        let der = Convert.FromBase64String(
            "MIICTjCCAdOgAwIBAgIKPPYHqWhwDtqLhDAKBggqhkjOPQQDAzBrMQswCQYDVQQGEwJJTjETMBEG" +
            "A1UECxMKZW1TaWduIFBLSTElMCMGA1UEChMcZU11ZGhyYSBUZWNobm9sb2dpZXMgTGltaXRlZDEg" +
            "MB4GA1UEAxMXZW1TaWduIEVDQyBSb290IENBIC0gRzMwHhcNMTgwMjE4MTgzMDAwWhcNNDMwMjE4" +
            "MTgzMDAwWjBrMQswCQYDVQQGEwJJTjETMBEGA1UECxMKZW1TaWduIFBLSTElMCMGA1UEChMcZU11" +
            "ZGhyYSBUZWNobm9sb2dpZXMgTGltaXRlZDEgMB4GA1UEAxMXZW1TaWduIEVDQyBSb290IENBIC0g" +
            "RzMwdjAQBgcqhkjOPQIBBgUrgQQAIgNiAAQjpQy4LRL1KPOxst3iAhKAnjlfSU2fySU0WXTsuwYc" +
            "58Byr+iuL+FBVIcUqEqy6HyC5ltqtdyzdc6LBtCGI79G1Y4PPwT01xySfvalY8L1X44uT6EYGQIr" +
            "MgqCZH0Wk9GjQjBAMB0GA1UdDgQWBBR8XQKEE9TMipuBzhccLikenEhjQjAOBgNVHQ8BAf8EBAMC" +
            "AQYwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAwNpADBmAjEAvvNhzwIQHWSVB7gYboiFBS+D" +
            "CBeQyh+KTOgNG3qxrdWBCUfvO6wIBHxcmbHtRwfSAjEAnbpV/KlK6O3t5nYBQnvI+GDZjVGLVTv7" +
            "jHvrZQnD+JbNR6iC8hZVdyR+EhCVBCyj")
        using let certificate = X509CertificateLoader.LoadCertificate(der)
        using let chain = X509Chain()
        Assert.False(FetchTrustRoots(_ -> nil, _ -> {}).Validate(this, certificate, chain, SslPolicyErrors.None))
    }

    private async func RentAfterAsync(start Task, pool FetchClientPool, key FetchClientKey) Task[HttpMessageInvoker] {
        await start
        using let lease = pool.Rent(key, false)
        return lease.Client
    }

    private func Key(i int32) FetchClientKey ->
        FetchClientKey(nil, TimeSpan.FromSeconds(i + 1), TimeSpan.FromSeconds(4), TimeSpan.FromMinutes(2))

    private async func DialLoopbackAsync(addresses []IPAddress, port int32, token CancellationToken) ValueTask[Stream] {
        Assert.All(addresses, address -> Assert.True(IPAddress.IsLoopback(address)))
        let socket = Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp)
        try {
            await socket.ConnectAsync(IPAddress.Loopback, port, token)
            return NetworkStream(socket, ownsSocket: true)
        } catch (Exception) {
            socket.Dispose()
            rethrow
        }
    }

    private func Listen() TcpListener {
        let listener = TcpListener(IPAddress.Loopback, 0)
        listener.Start()
        return listener
    }

    private func LocalUrl(listener TcpListener, scheme string = "http") Uri ->
        Uri("$scheme://localhost:${IPEndPoint(listener.LocalEndpoint).Port}/")

    private async func ServeAsync(listener TcpListener, replies []string, token CancellationToken, hold Task? = nil,
                                  certificate X509Certificate2? = nil, observe Action[[]string]? = nil,
                                  expectedBody string? = nil) Task {
        for reply in replies {
            using let client = await listener.AcceptTcpClientAsync(token)
            using let network = client.GetStream()
            if certificate != nil {
                using let tls = SslStream(network)
                await tls.AuthenticateAsServerAsync(SslServerAuthenticationOptions{ServerCertificate: certificate}, token)
                await ReplyAsync(tls, reply, token, observe, expectedBody)
            } else {
                await ReplyAsync(network, reply, token, observe, expectedBody)
                if hold != nil { await hold.WaitAsync(token) }
            }
        }
    }

    private async func ReplyAsync(stream Stream, response string, token CancellationToken,
                                  observe Action[[]string]?, expectedBody string?) Task {
        using let reader = StreamReader(stream, Encoding.ASCII, leaveOpen: true)
        let lines = List[string]()
        for {
            let line = await reader.ReadLineAsync(token)
            if string.IsNullOrEmpty(line) { break }
            if observe != nil { lines.Add(line) }
        }
        observe?.Invoke(lines.ToArray())
        if expectedBody != nil {
            let body = [expectedBody.Length]char
            let count = await reader.ReadBlockAsync(body.AsMemory(), token)
            Assert.Equal(expectedBody.Length, count)
            Assert.Equal(expectedBody, String(body))
        }
        await stream.WriteAsync(Encoding.ASCII.GetBytes(response).AsMemory(), token)
    }

    private sealed class FixtureHandler : HttpMessageHandler {
        protected override func SendAsync(message HttpRequestMessage, token CancellationToken) Task[HttpResponseMessage] ->
            throw NotSupportedException()
    }
}
