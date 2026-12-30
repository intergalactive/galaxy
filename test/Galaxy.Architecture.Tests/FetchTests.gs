package Galaxy.Architecture.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.Network
import Galaxy.Base.Redaction
import Galaxy.Base.Time
import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Diagnostics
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
    public async func BufferedHttpBodyTimeoutOnHandlersFinalWriteIsAnUploadFailure() Task {
        using let written = MemoryStream()
        var writes = 0
        using let fetch = EngineFetch(LaunchConfiguration(), ManualTimeProvider(), _ -> nil, _ -> {},
            dial: (_, _, _) -> ValueTask[Stream](ScriptedHttpStream(written, observeWrite: () -> {
                writes++
                throw TimeoutException("final write")
            })))
        let provider = fetch.CreateProviderClient()
        let bytes = Encoding.ASCII.GetBytes("small buffered body")
        let _ = await Assert.ThrowsAsync[ProviderUploadTimeoutException](() ->
            provider.OpenAsync(Uri("http://127.0.0.1/"), HttpMethod.Post, Array.Empty[FetchHeader](),
                bytes.AsMemory(), CancellationToken.None))
        Assert.Equal(1, writes)
        Assert.EndsWith("\r\n\r\nsmall buffered body", Encoding.ASCII.GetString(written.ToArray()))
    }

    @Fact
    public async func FlushTimeoutAfterSerializationIsAnUploadFailure() Task {
        let launch = LaunchConfiguration()
        let dialer = FetchDialer(NetworkAdmission(launch), FetchTrustRoots(_ -> nil, _ -> {}))
        using let content = ProviderUploadContent([]uint8{1}.AsMemory())
        using let stream = dialer.ObserveRequestWrites(FlushTimeoutStream())
        using let tracking = dialer.TrackDispatch(nil, CancellationToken.None, content)
        let _ = await Assert.ThrowsAsync[TimeoutException](() -> stream.FlushAsync(CancellationToken.None))
        await content.CopyToAsync(stream)
        let _ = await Assert.ThrowsAsync[ProviderUploadTimeoutException](() -> stream.FlushAsync(CancellationToken.None))
    }

    @Fact
    public async func UploadRetryRedialAsksOfflineAdmissionBeforeResolving() Task {
        var resolutions = 0
        var dials = 0
        using let written = MemoryStream()
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), ManualTimeProvider(), _ -> nil, _ -> {},
            resolve: (_, _) -> {
                resolutions++
                return Task.FromResult([]IPAddress{IPAddress.Loopback})
            }, dial: (_, _, _) -> {
                dials++
                return ValueTask[Stream](ScriptedHttpStream(written,
                    "HTTP/1.1 408 Request Timeout\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"))
            })
        let provider = fetch.CreateProviderClient()
        let headers = Array.Empty[FetchHeader]()
        let body = []uint8{123, 125}
        using let response = await provider.OpenAsync(Uri("http://127.0.0.1/"), HttpMethod.Post, headers,
            body.AsMemory(), CancellationToken.None)
        Assert.Equal(408, response.Status)
        let _ = await Assert.ThrowsAsync[OfflineRequestRefusal](() -> provider.OpenAsync(Uri("http://provider.invalid/"),
            HttpMethod.Post, headers, body.AsMemory(), CancellationToken.None, freshConnection: true))
        Assert.Equal(1, dials)
        Assert.Equal(0, resolutions)
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func CancellationBeforeDispatchSendsNoBytes(byAlias bool) Task {
        using let written = MemoryStream()
        using let run = CancellationTokenSource()
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), ManualTimeProvider(), _ -> nil, _ -> {},
            dial: (_, _, _) -> ValueTask[Stream](ScriptedHttpStream(written)))
        let provider = fetch.CreateProviderClient()
        using let registration = provider.Reserve("before", run: run)
        if byAlias { await fetch.CancelAsync("before") }
        else { await fetch.CancelAsync(registration.Id) }
        Assert.True(run.IsCancellationRequested)
        let failure = await Assert.ThrowsAnyAsync[OperationCanceledException](() ->
            provider.OpenAsync(Uri("http://127.0.0.1/"), HttpMethod.Post, []FetchHeader{}, nil, run.Token, registration))
        Assert.Equal("Request was aborted.", failure.Message)
        Assert.Equal(0L, written.Length)
    }

    @Fact
    public async func ClosingConnectionCancelsOnlyItsRequests() Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(dataDirectory: AppContext.BaseDirectory))
        using let connection = engine.OpenConnection()
        using let other = engine.OpenConnection()
        using let written = MemoryStream()
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), ManualTimeProvider(), _ -> nil, _ -> {},
            dial: (_, _, _) -> ValueTask[Stream](ScriptedHttpStream(written)))
        let provider = fetch.CreateProviderClient()
        let url = Uri("http://127.0.0.1/")
        using let reserved = provider.Reserve("late", connection)
        using let live = provider.Reserve("live", connection)
        using let independent = provider.Reserve("other", other)
        using let separateRegistry = FetchCancellation().Register()
        using let response = await provider.OpenAsync(url, HttpMethod.Get, []FetchHeader{}, nil, CancellationToken.None, live)
        Assert.Equal(live.Id, response.RequestId)
        Assert.NotEqual(0L, live.Id)
        Assert.NotEqual(live.Id, independent.Id)
        Assert.NotEqual(reserved.Id, separateRegistry.Id)
        connection.Dispose()
        await connection.CloseCompletion
        using let reusedPending = provider.Reserve("late", other)
        using let reusedLive = provider.Reserve("live", other)
        Assert.True(reserved.Token.IsCancellationRequested)
        Assert.False(independent.Token.IsCancellationRequested)
        let before = written.Length
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() ->
            provider.OpenAsync(url, HttpMethod.Get, []FetchHeader{}, nil, CancellationToken.None, reserved))
        Assert.Equal(before, written.Length)
        await fetch.CancelAsync(reserved.Id)
        Assert.False(reusedPending.Token.IsCancellationRequested)
        Assert.False(reusedLive.Token.IsCancellationRequested)
        let failure = await Assert.ThrowsAnyAsync[OperationCanceledException](() ->
            response.ReadAsync(([1]uint8).AsMemory(), CancellationToken.None).AsTask())
        Assert.Equal("Request was aborted.", failure.Message)
    }

    @Fact
    public async func ClosingConnectionUntracksAnAbandonedResponse() Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(dataDirectory: AppContext.BaseDirectory))
        using let connection = engine.OpenConnection()
        using let written = MemoryStream()
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), ManualTimeProvider(), _ -> nil, _ -> {},
            dial: (_, _, _) -> ValueTask[Stream](ScriptedHttpStream(written)))
        let request = FetchRequest(Uri("http://127.0.0.1/"))
        request.Owner = FetchOwner(FetchOwnerKind.Connection, connection)
        let response = await fetch.OpenAsync(request, CancellationToken.None)
        Assert.True(response.RequestId != 0L)
        Assert.Equal(1, fetch.ActiveResponseCount)
        connection.Dispose()
        await connection.CloseCompletion
        Assert.Equal(0, fetch.ActiveResponseCount)
    }

    @Fact
    public async func ShutdownJoinsResponseRetirementAlreadyStartedByCancellation() Task {
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let release = ManualResetEventSlim()
        using let pool = FetchClientPool(_ -> HttpMessageInvoker(FixtureHandler()))
        let lease = pool.Rent(FetchClientKey(nil, TimeSpan.Zero, TimeSpan.Zero, TimeSpan.Zero), false)
        let body = BlockingDisposeStream(entered, release)
        let message = HttpResponseMessage(HttpStatusCode.OK)
        message.Content = StreamContent(body)
        using let response = FetchStream(Uri("http://127.0.0.1/"), message, body, lease)
        using let registration = FetchCancellation().Register()
        let lifetime = CancellationTokenSource()
        response.SetLifetime(ManualTimeProvider(), nil, lifetime, CancellationToken.None, CancellationToken.None,
            CancellationToken.None, registration, 1000, nil, _ -> {})
        response.CloseOnCancellation()
        let cancelling = lifetime.CancelAsync()
        var closing = Task.CompletedTask
        try {
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(15))
            closing = response.CloseForShutdownAsync(Task.CompletedTask)
            Assert.False(closing.IsCompleted)
        } finally {
            release.Set()
            await Task.WhenAll(cancelling, closing)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ProviderDeliversCompletedFramesBeforeLimitFailure(cancelInCallback bool) Task {
        using let written = MemoryStream()
        using let cancellation = CancellationTokenSource()
        let body = "data: ok\n\nxxxxxxxxx"
        let reply = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${body.Length}\r\nConnection: close\r\n\r\n$body"
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), ManualTimeProvider(), _ -> nil, _ -> {},
            dial: (_, _, _) -> ValueTask[Stream](ScriptedHttpStream(written, reply)))
        using let response = await fetch.CreateProviderClient().OpenAsync(Uri("http://127.0.0.1/"),
            HttpMethod.Get, []FetchHeader{}, nil, CancellationToken.None)
        using let parser = SseParser(8, SseParser.DefaultEventBytes)
        let delivered = List[SseEvent]()
        let pending = response.ReadWireAsync(parser, frame -> {
            delivered.Add(frame)
            if cancelInCallback { cancellation.Cancel() }
            return ValueTask.CompletedTask
        }, cancellation.Token)
        if cancelInCallback {
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> pending)
        } else {
            let failure = await Assert.ThrowsAsync[SseLimitException](() -> pending)
            Assert.Equal(SseLimit.Line, failure.Limit)
        }
        Assert.True(parser.IsStopped)
        Assert.Equal("ok", Assert.Single(delivered).Data)
    }

    @Theory
    @InlineData(200, "Application/Json; charset=utf-8", "{\"ok\":true}", "{\"ok\":true}", nil)
    @InlineData(429, "application/json", "{\"error\":{\"message\":\"busy\"}}", nil, "rate_limit")
    @InlineData(200, "text/event-stream", "data: {\"error\":{\"message\":\"late\"}}\n\n", nil, "api_error")
    @InlineData(200, "text/event-stream", " {\n  \"error\": {\"message\":\"late\"}\n}", nil, "api_error")
    public async func ProviderSeparatesBufferedCompletionAndWireErrors(status int32, contentType string, body string,
                                                                       completion string?, category string?) Task {
        using let written = MemoryStream()
        let reply = "HTTP/1.1 $status Fixture\r\nContent-Type: $contentType\r\nContent-Length: ${body.Length}\r\nConnection: close\r\n\r\n$body"
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), ManualTimeProvider(), _ -> nil, _ -> {},
            dial: (_, _, _) -> ValueTask[Stream](ScriptedHttpStream(written, reply)))
        using let response = await fetch.CreateProviderClient().OpenAsync(Uri("http://127.0.0.1/"),
            HttpMethod.Get, []FetchHeader{}, nil, CancellationToken.None)
        using let parser = SseParser()
        let result = await response.ReadWireAsync(parser, _ -> throw InvalidOperationException("Unexpected SSE frame."),
            CancellationToken.None)
        Assert.Equal(completion, result.BufferedJson)
        Assert.Equal(category, result.Error?.Category)
    }

    @Fact
    public async func ProviderHandlerDoesNotPropagateActivityHeaders() Task {
        let captured = List[MemoryStream]()
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), TimeProvider.System, _ -> nil, _ -> {},
            (_, _) -> { throw InvalidOperationException("Unexpected DNS query.") },
            (_, _, _) -> {
                let bytes = MemoryStream()
                captured.Add(bytes)
                return ValueTask[Stream](ScriptedHttpStream(bytes))
            })
        let endpoint = Uri("http://127.0.0.1/")
        using let activity = Activity("provider trace").SetIdFormat(ActivityIdFormat.W3C).Start()
        activity.TraceStateString = "fixture=value"
        let _ = activity.AddBaggage("fixture", "value")
        let regular = await fetch.SendAsync(FetchRequest(endpoint), watchdog.Token)
        Assert.Equal(200, regular.Status)
        using let provider = await fetch.CreateProviderClient().OpenAsync(endpoint, HttpMethod.Get, []FetchHeader{},
            nil, watchdog.Token)
        Assert.Equal(200, provider.Status)
        Assert.Equal(2, captured.Count)
        let control = Encoding.ASCII.GetString(captured[0].ToArray())
        Assert.Contains("\r\ntraceparent:", control, StringComparison.OrdinalIgnoreCase)
        let request = Encoding.ASCII.GetString(captured[1].ToArray())
        for header in []string{"traceparent", "tracestate", "baggage", "request-id", "correlation-context"} {
            Assert.DoesNotContain("\r\n$header:", request, StringComparison.OrdinalIgnoreCase)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ProviderReturnsCrossOriginRedirectWithoutSendingCredentials(remote bool) Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let first = Listen()
        using let second = Listen()
        let location = if remote { "https://provider.invalid/next" } else { "http://${second.LocalEndpoint}/next" }
        let observed = List[string]()
        let server = ServeAsync(first, []string{
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: $location\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        }, watchdog.Token, observe: lines -> observed.AddRange(lines))
        var dials = 0
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), TimeProvider.System, _ -> nil, _ -> {},
            (_, _) -> { throw InvalidOperationException("Unexpected DNS query.") },
            (addresses, port, token) -> {
                let _ = Interlocked.Increment(ref dials)
                return DialLoopbackAsync(addresses, port, token)
            })
        let provider = fetch.CreateProviderClient()
        let endpoint = "http://${first.LocalEndpoint}/"
        using let config = ProviderConfiguration.Validate(ProviderConfig{BaseUrl: endpoint, BearerToken: "fixture-token"},
            RedactionFilter(TimeProvider.System), (message string) -> {})
        using let response = await provider.OpenAsync(config, Uri(endpoint), HttpMethod.Get,
            []FetchHeader{FetchHeader("Authorization", "ignored"), FetchHeader("X-Api-Key", "fixture-key")},
            nil, watchdog.Token)
        Assert.Equal(307, response.Status)
        Assert.Equal(location, Assert.Single(response.Headers["location"]))
        await server
        Assert.Contains("Authorization: Bearer fixture-token", observed)
        Assert.Contains("X-Api-Key: fixture-key", observed)
        Assert.Equal(1, dials)
        Assert.False(second.Pending())
    }

    @Fact
    public async func ProviderProxyChangePartitionsRegistrationAndLoopbackRemainsDirect() Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let listener = Listen()
        var proxy = "socks5://user:fixture-secret@one.invalid:9"
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System,
            key -> if key == "HTTPS_PROXY" { proxy } else { nil }, _ -> {},
            (_, _) -> { throw InvalidOperationException("Unexpected DNS query.") },
            (addresses, port, token) -> {
                Assert.Equal(IPEndPoint(listener.LocalEndpoint).Port, port)
                return DialLoopbackAsync(addresses, port, token)
            })
        let initial = fetch.CreateProviderClient()
        Assert.Equal(initial.NetworkingId, fetch.CreateProviderClient().NetworkingId)
        proxy = "http://two.invalid:9"
        let updated = fetch.CreateProviderClient()
        Assert.NotEqual(initial.NetworkingId, updated.NetworkingId)
        let failure = await Assert.ThrowsAsync[ProviderHttpConfigurationException](() ->
            initial.OpenAsync(Uri("https://provider.invalid/"), HttpMethod.Get, []FetchHeader{}, nil, watchdog.Token))
        Assert.Equal("Invalid environment proxy URL.", failure.Message)
        Assert.DoesNotContain("fixture-secret", failure.ToString())
        let server = ServeAsync(listener, []string{Ok}, watchdog.Token)
        using let response = await updated.OpenAsync(Uri("http://${listener.LocalEndpoint}/"), HttpMethod.Get,
            []FetchHeader{}, nil, watchdog.Token)
        Assert.Equal(200, response.Status)
        await server
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ProviderDoesNotExposeMalformedWireDataInExceptions(trailer bool) Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let listener = Listen()
        let reply = if trailer {
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n1\r\nx\r\n0\r\nfixture-echoed-secret\r\n\r\n"
        } else { "HTTP/1.1 fixture-echoed-secret\r\n\r\n" }
        let server = ServeAsync(listener, []string{reply}, watchdog.Token)
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {})
        let provider = fetch.CreateProviderClient()
        let url = Uri("http://${listener.LocalEndpoint}/")
        var failure HttpRequestException
        if trailer {
            using let response = await provider.OpenAsync(url, HttpMethod.Get, []FetchHeader{}, nil, watchdog.Token)
            failure = await Assert.ThrowsAsync[HttpRequestException](() -> response.ReadErrorBodyAsync(watchdog.Token))
        } else {
            failure = await Assert.ThrowsAsync[HttpRequestException](() ->
                provider.OpenAsync(url, HttpMethod.Get, []FetchHeader{}, nil, watchdog.Token))
        }
        Assert.DoesNotContain("fixture-echoed-secret", failure.ToString())
        Assert.Null(failure.InnerException)
        await server
    }

    @Fact
    public async func ProviderDoesNotReplayBodylessPostAfterPeerCloses() Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let stop = CancellationTokenSource.CreateLinkedTokenSource(watchdog.Token)
        using let listener = Listen()
        var requests = 0
        let server = ServeAsync(listener, []string{"", Ok}, stop.Token, observe: lines -> {
            Assert.StartsWith("POST ", lines[0])
            let _ = Interlocked.Increment(ref requests)
        })
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {})
        try {
            let failure = await Assert.ThrowsAsync[HttpRequestException](() -> fetch.CreateProviderClient().OpenAsync(
                Uri("http://${listener.LocalEndpoint}/"), HttpMethod.Post, []FetchHeader{}, nil, watchdog.Token))
            Assert.Equal(HttpRequestError.ResponseEnded, failure.HttpRequestError)
        } finally {
            await stop.CancelAsync()
            try { await server }
            catch (OperationCanceledException) when stop.IsCancellationRequested {}
        }
        Assert.Equal(1, requests)
    }

    @Theory
    @InlineData("gzip", false)
    @InlineData("gzip, br", true)
    @InlineData("gzip; level=6", true)
    public async func ProviderCapsDecodedBytesAndRejectsRemainingEncodings(encoding string, rejectAtHeaders bool) Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let listener = Listen()
        let compressed = Convert.FromBase64String(if encoding == "gzip, br" { "iwuAH4sIAAAAAAAC/6uoGFgAADeK4KyAAAAAAw==" }
            else { "H4sIAAAAAAAC/6uoGFgAADeK4KyAAAAA" })
        let server = ServeProviderBytesAsync(listener, "Content-Encoding: $encoding\r\n", compressed, watchdog.Token)
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System,
            key -> if key == "GALAXY_LLM_RESPONSE_MAX_BYTES" { "40" } else { nil }, _ -> {})
        let provider = fetch.CreateProviderClient()
        let url = Uri("http://${listener.LocalEndpoint}/")
        let headers = []FetchHeader{FetchHeader("Accept-Encoding", "gzip, br")}
        if rejectAtHeaders {
            let _ = await Assert.ThrowsAsync[ProviderHttpConfigurationException](() ->
                provider.OpenAsync(url, HttpMethod.Get, headers, nil, watchdog.Token))
        } else {
            using let response = await provider.OpenAsync(url, HttpMethod.Get, headers, nil, watchdog.Token)
            let _ = await Assert.ThrowsAsync[ProviderHttpConfigurationException](() -> response.ReadErrorBodyAsync(watchdog.Token))
        }
        await server
    }

    @Theory
    @InlineData("utf-16", true, true)
    @InlineData("UTF-16", false, true)
    @InlineData("utf-16", false, false)
    @InlineData("utf-16le", true, false)
    @InlineData("utf-16be", false, false)
    public async func ProviderDecodesUtf16Errors(charset string, littleEndian bool, bom bool) Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let listener = Listen()
        let encoding = if littleEndian { Encoding.Unicode } else { Encoding.BigEndianUnicode }
        let text = encoding.GetBytes("café!")
        let bytes = List[uint8]()
        if bom { bytes.AddRange(encoding.GetPreamble()) }
        bytes.AddRange(text)
        let server = ServeProviderBytesAsync(listener, "Content-Type: text/plain; charset=$charset\r\n",
            bytes.ToArray(), watchdog.Token)
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {})
        using let response = await fetch.CreateProviderClient().OpenAsync(Uri("http://${listener.LocalEndpoint}/"),
            HttpMethod.Get, []FetchHeader{}, nil, watchdog.Token)
        Assert.Equal("café!", await response.ReadErrorBodyAsync(watchdog.Token))
        await server
    }

    private async func ServeProviderBytesAsync(listener TcpListener, headers string, body []uint8, token CancellationToken) Task {
        using let client = await listener.AcceptTcpClientAsync(token)
        using let network = client.GetStream()
        await ReplyAsync(network, "", token, nil, nil)
        let reply = List[uint8](Encoding.ASCII.GetBytes(
            "HTTP/1.1 400 Bad Request\r\n${headers}Content-Length: ${body.Length}\r\nConnection: close\r\n\r\n"))
        reply.AddRange(body)
        await network.WriteAsync(reply.ToArray().AsMemory(), token)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ProviderSeparatesHeaderDeadlineFromBodyIdle(bodyIdle bool) Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let listener = Listen()
        let received = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let produce = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let server = ServeProviderDeadlineAsync(listener, received, bodyIdle, produce.Task, release.Task, watchdog.Token)
        let clock = ManualTimeProvider()
        using let fetch = EngineFetch(LaunchConfiguration(), clock,
            key -> if key == "GALAXY_NATIVE_HTTP_TIMEOUT_MS" { "30" } else { nil }, _ -> {})
        try {
            let opening = fetch.CreateProviderClient().OpenAsync(Uri("http://${listener.LocalEndpoint}/"),
                HttpMethod.Get, []FetchHeader{}, nil, watchdog.Token)
            await received.Task.WaitAsync(watchdog.Token)
            if bodyIdle {
                using let response = await opening
                let chunk = ([1]uint8).AsMemory()
                clock.Advance(TimeSpan.FromMilliseconds(30))
                produce.SetResult()
                Assert.Equal(1, await response.ReadAsync(chunk, watchdog.Token))
                let reading = response.ReadAsync(chunk, watchdog.Token).AsTask()
                clock.Advance(TimeSpan.FromMilliseconds(699999))
                Assert.False(reading.IsCompleted)
                clock.Advance(TimeSpan.FromMilliseconds(1))
                let _ = await Assert.ThrowsAsync[TimeoutException](() -> reading)
            } else {
                clock.Advance(TimeSpan.FromMilliseconds(29))
                Assert.False(opening.IsCompleted)
                clock.Advance(TimeSpan.FromMilliseconds(1))
                let _ = await Assert.ThrowsAsync[TimeoutException](() -> opening)
            }
        } finally {
            produce.TrySetResult()
            release.TrySetResult()
            await server
        }
    }

    private async func ServeProviderDeadlineAsync(listener TcpListener, received TaskCompletionSource,
                                                  bodyIdle bool, produce Task, release Task, token CancellationToken) Task {
        using let client = await listener.AcceptTcpClientAsync(token)
        using let network = client.GetStream()
        let reply = if bodyIdle { "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n" } else { "" }
        await ReplyAsync(network, reply, token, _ -> received.SetResult(), nil)
        if bodyIdle {
            await produce.WaitAsync(token)
            await network.WriteAsync([]uint8{1}.AsMemory(), token)
        }
        await release.WaitAsync(token)
    }

    @Theory
    @InlineData(4, true)
    @InlineData(5, false)
    public async func ProviderNormalizesHeadersAndBoundsCharsetDecodedError(cap int32, oversized bool) Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let listener = Listen()
        let observed = List[string]()
        let redirect = "HTTP/1.1 307 Temporary Redirect\r\nLocation: /next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        let server = ServeAsync(listener, []string{redirect}, watchdog.Token, observe: lines -> observed.AddRange(lines))
        let peer = ReplyProviderErrorAsync(listener, server, watchdog.Token)
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System,
            key -> if key == "GALAXY_LLM_RESPONSE_MAX_BYTES" { cap.ToString() } else { nil }, _ -> {})
        using let response = await fetch.CreateProviderClient().OpenAsync(Uri("http://${listener.LocalEndpoint}/"), HttpMethod.Get,
            []FetchHeader{FetchHeader("X-Test", "discarded"), FetchHeader("x-test", "last")}, nil, watchdog.Token)
        Assert.Equal(400, response.Status)
        Assert.Contains("x-test: last", observed)
        Assert.DoesNotContain(observed, line -> line.Contains("discarded"))
        Assert.Equal("one, two", Assert.Single(response.Headers["x-example"]))
        Assert.Equal([]string{"a=1", "b=2"}, response.Headers["set-cookie"])
        if oversized {
            let failure = await Assert.ThrowsAsync[ProviderHttpConfigurationException](() -> response.ReadErrorBodyAsync(watchdog.Token))
            Assert.Contains("GALAXY_LLM_RESPONSE_MAX_BYTES", failure.Message)
        } else {
            Assert.Equal("café!", await response.ReadErrorBodyAsync(watchdog.Token))
        }
        await peer
    }

    private async func ReplyProviderErrorAsync(listener TcpListener, previous Task, token CancellationToken) Task {
        await previous
        using let client = await listener.AcceptTcpClientAsync(token)
        using let network = client.GetStream()
        await ReplyAsync(network, "HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=\"iso-8859-1\"\r\n" +
            "X-Example: one\r\nx-example: two\r\nSet-Cookie: a=1\r\nSet-Cookie: b=2\r\n" +
            "Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n", token, nil, nil)
        await network.WriteAsync(Encoding.Latin1.GetBytes("4\r\ncafé\r\n1\r\n!\r\n0\r\n\r\n").AsMemory(), token)
    }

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
    public func ApplePeerTrustIsNotInspectedUnlessFetchWasDisabled() {
        let peer = nint(42)
        var blocked = false
        let accepted = AppleCachedRevocation.WithFetchDisabled(peer, (handle, allowed) -> {
            Assert.Equal(peer, handle)
            Assert.Equal(uint8(0), allowed)
            blocked = true
            return 0
        }, handle -> blocked && handle == peer)
        Assert.True(accepted)
        Assert.False(AppleCachedRevocation.WithFetchDisabled(peer, (_, _) -> -1,
            _ -> { throw InvalidOperationException("Trust was inspected after policy setup failed.") }))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func MacTlsDoesNotFetchAMissingIssuerBeforeValidation(offline bool) Task {
        if !OperatingSystem.IsMacOS() { return }
        await ProbeIssuerFetchAsync(offline)
    }

    @Fact
    public async func MacTlsUsesBundleIntermediateWhenPeerSendsOnlyLeaf() Task {
        if !OperatingSystem.IsMacOS() { return }
        await ProbeIssuerFetchAsync(true, bundleIntermediate: true)
    }

    @Theory
    @InlineData(70)
    @InlineData(40)
    @InlineData(0)
    @InlineData(-1)
    public async func FetchTlsRecognizesOnlyExplicitProtocolVersionAlert(alert int32) Task {
        if !OperatingSystem.IsMacOS() && !OperatingSystem.IsLinux() { return }
        using let listener = Listen()
        using let watch = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let clock = ManualTimeProvider()
        let hello = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var dials = 0
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), clock, _ -> nil, _ -> {},
            dial: (addresses, port, token) -> {
                let _ = Interlocked.Increment(ref dials)
                return DialLoopbackAsync(addresses, port, token)
            })
        let peer = ServeTlsAlertAsync(listener, alert, hello, watch.Token)
        let request = FetchRequest(LocalUrl(listener, "https"))
        request.TimeoutMs = 1000
        let pending = fetch.SendAsync(request, watch.Token)
        try {
            let first = await Task.WhenAny(peer, hello.Task).WaitAsync(watch.Token)
            await first
            if alert < 0 {
                clock.Advance(TimeSpan.FromSeconds(1))
                let _ = await Assert.ThrowsAsync[TimeoutException](() -> pending)
            } else {
                let error = await Assert.ThrowsAsync[HttpRequestException](() -> pending)
                Assert.Equal(HttpRequestError.SecureConnectionError, error.HttpRequestError)
                let failure = ProviderHttpClient.ClassifyHttp(error, error.HttpRequestError, "generic TLS failure")
                Assert.Equal(if alert == 70 { TransportFailureKind.TlsVersionUnsupported } else {
                    TransportFailureKind.Configuration
                }, failure.Kind)
            }
            Assert.Equal(1, Volatile.Read(in dials))
        } finally {
            await watch.CancelAsync()
            await peer
        }
    }

    private async func ServeTlsAlertAsync(listener TcpListener, alert int32, hello TaskCompletionSource,
                                          token CancellationToken) Task {
        try {
            using let client = await listener.AcceptTcpClientAsync(token)
            using let network = client.GetStream()
            let header = [5]uint8
            await network.ReadExactlyAsync(header.AsMemory(), token)
            Assert.Equal(uint8(22), header[0])
            let payload = [int32(header[3]) * 256 + int32(header[4])]uint8
            await network.ReadExactlyAsync(payload.AsMemory(), token)
            Assert.Equal(uint8(1), payload[0])
            hello.SetResult()
            if alert != 0 {
                if alert > 0 {
                    // Fatal TLS alert in the record layer version used by the ClientHello.
                    let frame = []uint8{21, header[1], header[2], 0, 2, 2, uint8(alert)}
                    await network.WriteAsync(frame.AsMemory(), token)
                }
                await Task.Delay(Timeout.InfiniteTimeSpan, token)
            }
        } catch (OperationCanceledException) when (token.IsCancellationRequested) {}
    }

    private async func ProbeIssuerFetchAsync(offline bool, bundleIntermediate bool = false) Task {
        using let aia = Listen()
        using let listener = Listen()
        let issuerPath = "/issuer-${Guid.NewGuid():N}.cer"
        let controlPath = "/control-${Guid.NewGuid():N}.cer"
        let origin = "http://127.0.0.1:${IPEndPoint(aia.LocalEndpoint).Port}"
        using let rootKey = ECDsa.Create(ECCurve.NamedCurves.nistP256)
        using let issuerKey = ECDsa.Create(ECCurve.NamedCurves.nistP256)
        using let leafKey = ECDsa.Create(ECCurve.NamedCurves.nistP256)
        let now = DateTimeOffset.UtcNow
        let rootRequest = CertificateRequest("CN=No Fetch Root ${Guid.NewGuid():N}", rootKey, HashAlgorithmName.SHA256)
        rootRequest.CertificateExtensions.Add(X509BasicConstraintsExtension(true, false, 0, true))
        rootRequest.CertificateExtensions.Add(X509KeyUsageExtension(X509KeyUsageFlags.KeyCertSign, true))
        using let root = rootRequest.CreateSelfSigned(now.AddDays(-1), now.AddDays(2))
        let issuerRequest = CertificateRequest("CN=Missing Issuer ${Guid.NewGuid():N}", issuerKey, HashAlgorithmName.SHA256)
        issuerRequest.CertificateExtensions.Add(X509BasicConstraintsExtension(true, false, 0, true))
        issuerRequest.CertificateExtensions.Add(X509KeyUsageExtension(X509KeyUsageFlags.KeyCertSign, true))
        using let issuedCa = issuerRequest.Create(root, now.AddHours(-2), now.AddDays(1), []uint8{1})
        using let issuer = issuedCa.CopyWithPrivateKey(issuerKey)
        let server = CertificateRequest("CN=localhost", leafKey, HashAlgorithmName.SHA256)
        let san = SubjectAlternativeNameBuilder()
        san.AddDnsName("localhost")
        server.CertificateExtensions.Add(san.Build())
        server.CertificateExtensions.Add(X509AuthorityInformationAccessExtension(nil,
            []string{origin + issuerPath}))
        using let issued = server.Create(issuer, now.AddHours(-1), now.AddHours(1), []uint8{2})
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(25))
        let observed = List[string]()
        let issuerDer = issuer.RawData
        let responder = ServeIssuerAsync(aia, issuerDer, observed, watchdog.Token)
        try {
            // Apple permits but does not guarantee a fetch. Prove the listener sees a real
            // issuer download without touching the leaf's unique AIA URL.
            using let control = HttpClient(SocketsHttpHandler{UseProxy: false})
            Assert.Equal(issuerDer, await control.GetByteArrayAsync(origin + controlPath, watchdog.Token))
            using let certificate = issued.CopyWithPrivateKey(leafKey)
            let bundle = Path.Combine(AppContext.BaseDirectory, "fixture-${Guid.NewGuid():N}.pem")
            File.WriteAllText(bundle, (if bundleIntermediate { issuer.ExportCertificatePem() + "\n" } else { "" }) +
                root.ExportCertificatePem())
            try {
                using let fetch = EngineFetch(LaunchConfiguration(offline: offline), TimeProvider.System,
                    key -> if key == "SSL_CERT_FILE" { bundle } else { nil }, _ -> {}, dial: DialLoopbackAsync)
                let peer = ServeLeafAsync(listener, certificate, Ok, watchdog.Token)
                let request = fetch.SendAsync(FetchRequest(LocalUrl(listener, "https")), watchdog.Token)
                if bundleIntermediate {
                    await Task.WhenAll(peer, request)
                    Assert.Equal(200, (await request).Status)
                } else {
                    let failure = await Assert.ThrowsAsync[HttpRequestException](() -> request)
                    Assert.Equal(HttpRequestError.SecureConnectionError, failure.HttpRequestError)
                    let rejected = Assert.IsType[AuthenticationException](failure.InnerException)
                    Assert.Equal("The macOS TLS peer certificate was rejected.", rejected.Message)
                    try { await peer }
                    catch (AuthenticationException) {}
                    catch (IOException) {}
                }
            } finally {
                File.Delete(bundle)
            }
        } finally {
            watchdog.Cancel()
            await responder
        }
        Assert.StartsWith("GET $controlPath ", Assert.Single(observed))
    }

    private async func ServeIssuerAsync(listener TcpListener, issuer []uint8, observed List[string],
                                       token CancellationToken) Task {
        try {
            while true {
                using let client = await listener.AcceptTcpClientAsync(token).ConfigureAwait(false)
                using let network = client.GetStream()
                await ReplyAsync(network,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/pkix-cert\r\nContent-Length: ${issuer.Length}\r\nConnection: close\r\n\r\n",
                    token, lines -> { if lines.Length != 0 { observed.Add(lines[0]) } }, nil).ConfigureAwait(false)
                await network.WriteAsync(issuer.AsMemory(), token).ConfigureAwait(false)
            }
        } catch (OperationCanceledException) when (token.IsCancellationRequested) {}
    }

    @Fact
    public func TlsRecordBoundariesSurviveSplitHeadersAndPayloads() {
        let records = AppleTlsRecordBoundary()
        let header = []uint8{23, 3, 3, 1, 0}
        records.Append(header.AsSpan(0, 4))
        Assert.False(records.AtBoundary)
        records.Append(header.AsSpan(4))
        records.Append([255]uint8)
        Assert.False(records.AtBoundary)
        records.Append([]uint8{0, 23, 3, 3, 0, 0})
        Assert.True(records.AtBoundary)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func MacTlsDelimitsHttpBodyAtRecordBoundary(truncated bool) Task {
        if !OperatingSystem.IsMacOS() { return }
        using let listener = Listen()
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        await WithLoopbackTlsCertificateAsync(async (cert, bundle) -> {
            using let fetch = EngineFetch(LaunchConfiguration(offline: true), TimeProvider.System,
                name -> if name == "SSL_CERT_FILE" { bundle } else { nil }, _ -> {}, dial: DialLoopbackAsync)
            let peer = ServeCloseDelimitedAsync(listener, cert, truncated, watchdog.Token)
            using let response = await fetch.OpenAsync(FetchRequest(LocalUrl(listener, "https")), watchdog.Token)
            Assert.Equal(200, response.Status)
            let body = [2]uint8
            var count = 0
            while count < body.Length {
                let bytes = await response.ReadAsync(body.AsMemory(count), watchdog.Token)
                Assert.True(bytes != 0, "The complete TLS record was not delivered.")
                count += bytes
            }
            Assert.Equal("ok", Encoding.ASCII.GetString(body))
            if truncated {
                let error = await Assert.ThrowsAnyAsync[IOException](async () -> {
                    let _ = await response.ReadAsync(body.AsMemory(), watchdog.Token)
                })
                Assert.Contains("partial record", error.ToString())
            } else {
                Assert.Equal(0, await response.ReadAsync(body.AsMemory(), watchdog.Token))
            }
            await peer
        })
    }

    @Fact
    public async func MacTlsReusesConnectionWithIdleReadAheadAndDisposesPendingRead() Task {
        if !OperatingSystem.IsMacOS() { return }
        await WithLoopbackTlsCertificateAsync(async (cert, bundle) -> {
            using let listener = Listen()
            using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(20))
            let token = watchdog.Token
            let transport = TaskCompletionSource[ReadProbeNetworkStream](TaskCreationOptions.RunContinuationsAsynchronously)
            let secondRequest = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            let releaseReply = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            var dials = 0
            await using let fetch = EngineFetch(LaunchConfiguration(offline: true), TimeProvider.System,
                name -> if name == "SSL_CERT_FILE" { bundle } else { nil }, _ -> {},
                dial: async (_, port, cancellation) -> {
                    Assert.Equal(1, Interlocked.Increment(ref dials))
                    let socket = Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp)
                    try {
                        await socket.ConnectAsync(IPAddress.Loopback, port, cancellation)
                        let stream = ReadProbeNetworkStream(socket)
                        transport.SetResult(stream)
                        return stream
                    } catch (Exception) {
                        socket.Dispose()
                        rethrow
                    }
                })
            let peer = ServeKeepAliveTlsAsync(listener, cert, secondRequest, releaseReply.Task, token)
            try {
                let url = LocalUrl(listener, "https")
                let first = await fetch.SendAsync(FetchRequest(Uri(url, "/first")), token)
                Assert.Equal(200, first.Status)
                Assert.Equal("one", Encoding.ASCII.GetString(first.Body))
                let socketStream = await transport.Task.WaitAsync(token)

                // With no HTTP request in flight, only the idle pool probe can start a read.
                let readAhead = await socketStream.WaitForPendingReadAsync(token)
                let second = fetch.SendAsync(FetchRequest(Uri(url, "/second")), token)
                await secondRequest.Task.WaitAsync(token)
                Assert.False(second.IsCompleted)
                Assert.False(readAhead.IsCompleted)
                Assert.Equal(1, Volatile.Read(in dials))
                releaseReply.SetResult()
                let result = await second
                Assert.Equal(200, result.Status)
                Assert.Equal("two", Encoding.ASCII.GetString(result.Body))

                let idleRead = await socketStream.WaitForPendingReadAsync(token)
                Assert.NotSame(readAhead, idleRead)
                Assert.False(idleRead.IsCompleted)
                await fetch.DisposeAsync().AsTask().WaitAsync(token)
                try { Assert.Equal(0, await idleRead.WaitAsync(token)) }
                catch (IOException) {}
                catch (ObjectDisposedException) {}
                Assert.Equal(1, Volatile.Read(in dials))
                await peer
            } finally {
                watchdog.Cancel()
                try { await peer }
                catch (OperationCanceledException) when (token.IsCancellationRequested) {}
            }
        })
    }

    private async func ServeKeepAliveTlsAsync(listener TcpListener, cert X509Certificate2,
                                              secondRequest TaskCompletionSource, releaseReply Task, token CancellationToken) Task {
        using let client = await listener.AcceptTcpClientAsync(token)
        using let network = client.GetStream()
        using let tls = SslStream(network)
        await tls.AuthenticateAsServerAsync(SslServerAuthenticationOptions{ServerCertificate: cert}, token)
        let header = "HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n"
        await ReplyAsync(tls, header + "one", token, lines -> Assert.Equal("GET /first HTTP/1.1", lines[0]), nil)
        await ReplyAsync(tls, header + "two", token, lines -> {
            Assert.Equal("GET /second HTTP/1.1", lines[0])
            secondRequest.SetResult()
        }, nil, beforeReply: releaseReply)
        let eof = [1]uint8
        Assert.Equal(0, await network.ReadAsync(eof.AsMemory(), token))
    }

    private sealed class ReadProbeNetworkStream(socket Socket) : NetworkStream(socket, true) {
        private let gate object = Object()
        private var pending Task[int32]?
        private var next TaskCompletionSource[Task[int32]]?

        internal func WaitForPendingReadAsync(token CancellationToken) Task[Task[int32]] {
            lock gate {
                let active = pending
                if active != nil && !active.IsCompleted { return Task.FromResult(active) }
                let signal = TaskCompletionSource[Task[int32]](TaskCreationOptions.RunContinuationsAsynchronously)
                next = signal
                return signal.Task.WaitAsync(token)
            }
        }

        public override func ReadAsync(buffer Memory[uint8], token CancellationToken) ValueTask[int32] {
            lock gate {
                let read = base.ReadAsync(buffer, token)
                if read.IsCompleted { return read }
                let reading = read.AsTask()
                pending = reading
                next?.SetResult(reading)
                next = nil
                return ValueTask[int32](reading)
            }
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func MacTlsRejectsTrustedCertificateWithWrongOriginOrProxyName(viaProxy bool) Task {
        if !OperatingSystem.IsMacOS() { return }
        // A proxy must match its own endpoint even when the certificate matches the tunnel target.
        await WithLoopbackTlsCertificateAsync(async (cert, bundle) -> {
            using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
            let token = watchdog.Token
            for name in []string{"localhost", "127.0.0.1"} {
                let matches = name == "localhost"
                using let listener = Listen()
                let endpoint = Uri("https://$name:${IPEndPoint(listener.LocalEndpoint).Port}/")
                let target = if viaProxy { Uri("https://origin.invalid/") } else { endpoint }
                using let fetch = EngineFetch(LaunchConfiguration(offline: !viaProxy), TimeProvider.System,
                    key -> if key == "SSL_CERT_FILE" { bundle }
                        else if viaProxy && key == "HTTPS_PROXY" { endpoint.AbsoluteUri } else { nil },
                    _ -> {}, resolve: (_, _) -> { throw InvalidOperationException("Unexpected DNS lookup.") },
                    dial: DialLoopbackAsync)
                var requestLine string? = nil
                let reply = if viaProxy {
                    "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                } else { Ok }
                let peer = ServeAsync(listener, []string{reply}, token, certificate: cert, observe: lines -> {
                    if lines.Length != 0 { requestLine = lines[0] }
                }, protocols: SslProtocols.Tls12)
                let request = FetchRequest(target)
                if matches && !viaProxy {
                    Assert.Equal(200, (await fetch.SendAsync(request, token)).Status)
                } else {
                    let error = await Assert.ThrowsAsync[HttpRequestException](() -> fetch.SendAsync(request, token))
                    if matches {
                        Assert.Equal(HttpRequestError.ProxyTunnelError, error.HttpRequestError)
                        Assert.Equal(HttpStatusCode.BadGateway, error.StatusCode)
                    } else {
                        Assert.Equal(HttpRequestError.SecureConnectionError, error.HttpRequestError)
                        let certificateError = if viaProxy {
                            Assert.IsType[HttpRequestException](error.InnerException).InnerException
                        } else { error.InnerException }
                        let rejected = Assert.IsType[AuthenticationException](certificateError)
                        Assert.Equal("The macOS TLS peer certificate was rejected.", rejected.Message)
                        Assert.Equal(TransportFailureKind.Configuration,
                            ProviderHttpClient.ClassifyHttp(error, error.HttpRequestError, "certificate failure").Kind)
                    }
                }
                try { await peer }
                catch (AuthenticationException) when (!matches) {}
                catch (IOException) when (!matches) {}
                if matches {
                    Assert.Equal(if viaProxy { "CONNECT origin.invalid:443 HTTP/1.1" } else { "GET / HTTP/1.1" }, requestLine)
                } else { Assert.Null(requestLine) }
            }
        }, extraDnsName: "origin.invalid")
    }

    private async func WithLoopbackTlsCertificateAsync(test Func[X509Certificate2, string, Task],
                                                       extraDnsName string? = nil) Task {
        using let key = ECDsa.Create(ECCurve.NamedCurves.nistP256)
        using let leafKey = ECDsa.Create(ECCurve.NamedCurves.nistP256)
        let now = DateTimeOffset.UtcNow
        let issuer = CertificateRequest("CN=Loopback Test Root", key, HashAlgorithmName.SHA256)
        issuer.CertificateExtensions.Add(X509BasicConstraintsExtension(true, false, 0, true))
        issuer.CertificateExtensions.Add(X509KeyUsageExtension(X509KeyUsageFlags.KeyCertSign, true))
        using let root = issuer.CreateSelfSigned(now.AddDays(-1), now.AddDays(2))
        let req = CertificateRequest("CN=localhost", leafKey, HashAlgorithmName.SHA256)
        let san = SubjectAlternativeNameBuilder()
        san.AddDnsName("localhost")
        if extraDnsName != nil { san.AddDnsName(extraDnsName) }
        req.CertificateExtensions.Add(san.Build())
        using let issued = req.Create(root, now.AddHours(-1), now.AddDays(1), []uint8{1})
        using let cert = issued.CopyWithPrivateKey(leafKey)
        let bundle = Path.Combine(AppContext.BaseDirectory, "fixture-${Guid.NewGuid():N}.pem")
        File.WriteAllText(bundle, root.ExportCertificatePem())
        try {
            await test(cert, bundle)
        } finally {
            File.Delete(bundle)
        }
    }

    private async func ServeCloseDelimitedAsync(listener TcpListener, cert X509Certificate2,
                                               truncated bool, token CancellationToken) Task {
        using let client = await listener.AcceptTcpClientAsync(token)
        using let transport = ShortWriteNetworkStream(client.Client)
        using let tls = SslStream(transport)
        await tls.AuthenticateAsServerAsync(SslServerAuthenticationOptions{ServerCertificate: cert}, token)
        await ReplyAsync(tls, "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nok", token, nil, nil)
        if truncated {
            transport.ShortWrite = true
            await tls.WriteAsync(Encoding.ASCII.GetBytes("extra").AsMemory(), token)
        }
        client.Client.Shutdown(SocketShutdown.Send)
    }

    private sealed class ShortWriteNetworkStream(socket Socket) : NetworkStream(socket, false) {
        internal prop ShortWrite bool { get; set; }

        public override func WriteAsync(buffer ReadOnlyMemory[uint8], token CancellationToken) ValueTask ->
            base.WriteAsync(if ShortWrite { buffer.Slice(0, buffer.Length - 1) } else { buffer }, token)
    }

    private async func ServeLeafAsync(listener TcpListener, certificate X509Certificate2, reply string,
                                     token CancellationToken) Task {
        let context = SslStreamCertificateContext.Create(certificate, nil, offline: true)
        Assert.Empty(context.IntermediateCertificates)
        using let client = await listener.AcceptTcpClientAsync(token)
        using let network = client.GetStream()
        using let stream = SslStream(network)
        await stream.AuthenticateAsServerAsync(SslServerAuthenticationOptions{ServerCertificateContext: context}, token)
        await ReplyAsync(stream, reply, token, nil, nil)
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
        using let client = dialer.Build(FetchClientKey(nil, TestWatchdog.Timeout, Timeout.InfiniteTimeSpan, TimeSpan.Zero))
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

    @Fact
    public async func ConnectionAttemptCannotDialAfterShutdownDuringDns() Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let stopping = CancellationTokenSource()
        let started = TaskCompletionSource[CancellationToken](TaskCreationOptions.RunContinuationsAsynchronously)
        let dns = TaskCompletionSource[[]IPAddress](TaskCreationOptions.RunContinuationsAsynchronously)
        var dials = 0
        let adapter = FetchDialer(NetworkAdmission(LaunchConfiguration()), FetchTrustRoots(_ -> nil, _ -> {}),
            (_, token) -> {
                started.SetResult(token)
                return dns.Task
            }, (_, _, _) -> {
                let _ = Interlocked.Increment(ref dials)
                throw InvalidOperationException("Unexpected dial after shutdown.")
            }, stopping.Token)
        using let client = adapter.Build(FetchClientKey(nil, Timeout.InfiniteTimeSpan, TimeSpan.FromSeconds(4), TimeSpan.FromMinutes(2)))
        using let request = HttpRequestMessage(HttpMethod.Get, "http://paused.invalid/")
        let sending = client.SendAsync(request, watchdog.Token)
        try {
            let dnsToken = await started.Task.WaitAsync(watchdog.Token)
            await stopping.CancelAsync()
            Assert.True(dnsToken.IsCancellationRequested)
        } finally {
            dns.SetResult([]IPAddress{IPAddress.Loopback})
        }
        let failure = await Record.ExceptionAsync(() -> sending)
        Assert.True(failure is HttpRequestException || failure is OperationCanceledException)
        Assert.Equal(0, dials)
    }

    @Fact
    public async func PinnedAddressesBypassDnsAndNeverReuseConnections() Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let stop = CancellationTokenSource.CreateLinkedTokenSource(watchdog.Token)
        let token = watchdog.Token
        using let listener = Listen()
        let port = IPEndPoint(listener.LocalEndpoint).Port
        let pins = []IPAddress{IPAddress.Loopback, IPAddress.IPv6Loopback}
        let hosts = List[string]()
        let dialed = List[[]IPAddress]()
        var lookups = 0
        let server = ServeKeepAliveAsync(listener, hosts, stop.Token)
        try {
            using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {},
                resolve: (_, _) -> {
                    let _ = Interlocked.Increment(ref lookups)
                    throw InvalidOperationException("Unexpected DNS lookup.")
                }, dial: (addresses, target, cancellation) -> {
                    lock dialed { dialed.Add(addresses) }
                    return DialLoopbackAsync(addresses, target, cancellation)
                })
            let pinned = Uri("http://pinned.invalid:$port/")
            for attempt in 0 ... 2 {
                let request = PinnedRequest(pinned.AbsoluteUri, pins)
                request.AllowLocalhost = true
                Assert.Equal("ok", Encoding.ASCII.GetString((await fetch.SendAsync(request, token)).Body))
            }
            // The same keep-alive peer lets an unpinned client reuse its connection.
            for attempt in 0 ... 2 {
                Assert.Equal(200, (await fetch.SendAsync(FetchRequest(Uri("http://127.0.0.1:$port/")), token)).Status)
            }
            let _ = await Assert.ThrowsAsync[HttpRequestException](() -> fetch.SendAsync(FetchRequest(pinned), token))
            Assert.Equal(1, Volatile.Read(in lookups))
            lock dialed {
                Assert.Equal(3, dialed.Count)
                Assert.Equal(pins, dialed[0])
                Assert.Equal(pins, dialed[1])
                Assert.Equal([]IPAddress{IPAddress.Loopback}, dialed[2])
            }
            lock hosts {
                Assert.Equal([]string{"pinned.invalid:$port", "pinned.invalid:$port", "127.0.0.1:$port", "127.0.0.1:$port"},
                    hosts.ToArray())
            }
        } finally {
            stop.Cancel()
            await server
        }
    }

    @Fact
    public async func PinnedAddressesRejectCrossHostRedirectsAndSelectedProxyRoutes() Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let token = watchdog.Token
        using let written = MemoryStream()
        let pins = []IPAddress{IPAddress.Parse("192.0.2.10")}
        let replies = Queue[string]()
        var dials = 0
        var routes = 0
        await using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System,
            key -> if key == "HTTP_PROXY" { "http://proxy.invalid:9" } else if key == "NO_PROXY" { "pinned.invalid" } else { nil },
            _ -> {}, resolve: (_, _) -> { throw InvalidOperationException("Unexpected DNS lookup.") },
            dial: (addresses, port, _) -> {
                dials++
                Assert.Equal(pins, addresses)
                Assert.Equal(80, port)
                return ValueTask[Stream](ScriptedHttpStream(written, replies.Dequeue()))
            }, proxyResolver: (_, _) -> {
                routes++
                return ValueTask[FetchProxyRoute?](FetchProxyRoute(Uri("http://proxy.invalid:9")))
            })
        replies.Enqueue("HTTP/1.1 307 Temporary Redirect\r\nLocation: /next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        replies.Enqueue(Ok)
        let followed = await fetch.SendAsync(PinnedRequest("http://pinned.invalid/start", pins), token)
        Assert.Equal(Uri("http://pinned.invalid/next"), followed.Url)
        Assert.Equal(2, dials)
        replies.Enqueue("HTTP/1.1 307 Temporary Redirect\r\nLocation: http://other.invalid/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        let redirected = await Assert.ThrowsAsync[HttpRequestException](() ->
            fetch.OpenAsync(PinnedRequest("http://pinned.invalid/start", pins), token))
        Assert.Equal("Pinned addresses do not permit the HTTP target.", redirected.Message)
        Assert.Equal(3, dials)
        Assert.Empty(replies)
        let environment = await Assert.ThrowsAsync[HttpRequestException](() ->
            fetch.OpenAsync(PinnedRequest("http://proxied.invalid/", pins), token))
        Assert.Equal("Pinned HTTP targets require a direct connection.", environment.Message)
        let ambient = PinnedRequest("http://pinned.invalid/", pins)
        ambient.ProxyPolicy = ProxyMode.Ambient
        let resolved = await Assert.ThrowsAsync[HttpRequestException](() -> fetch.OpenAsync(ambient, token))
        Assert.Equal(environment.Message, resolved.Message)
        Assert.Equal(1, routes)
        Assert.Equal(3, dials)
    }

    @Theory
    @InlineData(false, "http://pinned.invalid/", "127.0.0.1", false, "address")
    @InlineData(false, "http://pinned.invalid/", "::ffff:127.0.0.1", false, "address")
    @InlineData(false, "http://pinned.invalid/", "192.0.2.10,::1", false, "address")
    @InlineData(false, "http://localhost/", "192.0.2.10", false, "target")
    @InlineData(false, "http://[::1]/", "192.0.2.10", false, "target")
    @InlineData(false, "http://pinned.invalid/", "127.0.0.1", true, "")
    @InlineData(false, "http://localhost/", "192.0.2.10", true, "")
    @InlineData(true, "http://localhost/", "192.0.2.10", true, "address")
    @InlineData(true, "http://127.0.0.1/", "127.0.0.1,192.0.2.10", true, "address")
    @InlineData(true, "http://localhost/", "::ffff:127.0.0.1,::1", true, "")
    public async func PinnedAddressesEnforceLoopbackAndOfflineLocalhostRules(offline bool, url string, pinned string,
                                                                              allowLocalhost bool, refusal string) Task {
        using let written = MemoryStream()
        let pins = ParsePins(pinned)
        var dials = 0
        using let fetch = EngineFetch(LaunchConfiguration(offline: offline), TimeProvider.System, _ -> nil, _ -> {},
            resolve: (_, _) -> { throw InvalidOperationException("Unexpected DNS lookup.") },
            dial: (addresses, _, _) -> {
                dials++
                Assert.Equal(pins, addresses)
                return ValueTask[Stream](ScriptedHttpStream(written))
            })
        let request = PinnedRequest(url, pins)
        request.AllowLocalhost = allowLocalhost
        if refusal.Length == 0 {
            Assert.Equal(200, (await fetch.SendAsync(request, CancellationToken.None)).Status)
            Assert.Equal(1, dials)
        } else {
            let error = await Assert.ThrowsAsync[HttpRequestException](() -> fetch.OpenAsync(request, CancellationToken.None))
            Assert.Equal(if refusal == "target" { "Pinned addresses do not permit the HTTP target." }
                else { "Pinned address is not permitted for the HTTP target." }, error.Message)
            Assert.Equal(0, dials)
        }
    }

    @Fact
    public async func OfflineDialerRefusesNonLoopbackPinsForLoopbackHosts() Task {
        var dials = 0
        let resolve Func[string, CancellationToken, Task[[]IPAddress]] = (_, _) -> {
            throw InvalidOperationException("Unexpected DNS lookup.")
        }
        let dial Func[[]IPAddress, int32, CancellationToken, ValueTask[Stream]] = (_, _, _) -> {
            dials++
            return ValueTask[Stream](MemoryStream())
        }
        let trust = FetchTrustRoots(_ -> nil, _ -> {})
        let offline = FetchDialer(NetworkAdmission(LaunchConfiguration(offline: true)), trust, resolve, dial)
        let target = Uri("http://localhost:8080/")
        let endpoint = DnsEndPoint("localhost", 8080)
        for pinned in []string{"192.0.2.10", "127.0.0.1,192.0.2.10"} {
            let failure = await Assert.ThrowsAsync[InvalidOperationException](() ->
                offline.ConnectAsync(target, endpoint, ParsePins(pinned), CancellationToken.None).AsTask())
            Assert.Equal("Offline HTTP connection must use the admitted endpoint.", failure.Message)
        }
        Assert.Equal(0, dials)
        using let loopback = await offline.ConnectAsync(target, endpoint, ParsePins("127.0.0.1,::1"), CancellationToken.None)
        Assert.Equal(1, dials)
        let online = FetchDialer(NetworkAdmission(LaunchConfiguration()), trust, resolve, dial)
        using let remote = await online.ConnectAsync(target, endpoint, ParsePins("192.0.2.10"), CancellationToken.None)
        Assert.Equal(2, dials)
    }

    private func PinnedRequest(url string, pins []IPAddress) FetchRequest {
        let request = FetchRequest(Uri(url))
        request.PinnedAddresses = pins
        return request
    }

    private func ParsePins(text string) []IPAddress {
        let pins = List[IPAddress]()
        for part in text.Split(',') { pins.Add(IPAddress.Parse(part)) }
        return pins.ToArray()
    }

    private async func ServeKeepAliveAsync(listener TcpListener, hosts List[string], token CancellationToken) Task {
        let sessions = List[Task]()
        try {
            while true {
                let client = await listener.AcceptTcpClientAsync(token)
                sessions.Add(ServeKeepAliveConnectionAsync(client, hosts, token))
            }
        } catch (OperationCanceledException) when (token.IsCancellationRequested) {}
        await Task.WhenAll(sessions)
    }

    private async func ServeKeepAliveConnectionAsync(client TcpClient, hosts List[string], token CancellationToken) Task {
        using let owned = client
        using let network = client.GetStream()
        using let reader = StreamReader(network, Encoding.ASCII, leaveOpen: true)
        try {
            for {
                let line = await reader.ReadLineAsync(token)
                if line == nil { return }
                if line.Length == 0 {
                    await network.WriteAsync(Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok").AsMemory(), token)
                } else if line.StartsWith("Host: ", StringComparison.OrdinalIgnoreCase) {
                    lock hosts { hosts.Add(line.Substring(6)) }
                }
            }
        } catch (IOException) {}
        catch (OperationCanceledException) when (token.IsCancellationRequested) {}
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
    @InlineData(307, false, false)
    @InlineData(308, true, false)
    @InlineData(303, false, false)
    @InlineData(307, false, true)
    public async func RedirectFiltersHeadersAcrossOriginsAndOnlyReplaysBodiesByOptIn(status int32, allowReplay bool, sameOrigin bool) Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let token = watchdog.Token
        using let first = Listen()
        using let second = Listen()
        let location = if sameOrigin { "/next" } else { "http://${second.LocalEndpoint}/next" }
        let redirect = "HTTP/1.1 $status Redirect\r\nLocation: $location\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        let observed = List[string]()
        let forwarded = List[string]()
        let source = if sameOrigin {
            ServeAsync(first, []string{redirect, Ok}, token, observe: lines -> {
                if observed.Count == 0 { observed.AddRange(lines) } else { forwarded.AddRange(lines) }
            }, expectedBody: "payload")
        } else {
            ServeAsync(first, []string{redirect}, token, observe: lines -> observed.AddRange(lines), expectedBody: "payload")
        }
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), TimeProvider.System, _ -> nil, _ -> {})
        let request = FetchRequest(Uri("http://${first.LocalEndpoint}/"))
        request.Method = HttpMethod.Post
        request.Body = Encoding.ASCII.GetBytes("payload").AsMemory()
        request.AllowCrossOriginBodyReplay = allowReplay
        let privateHeaders = []FetchHeader{FetchHeader("X-Api-Key", "fixture-key"),
            FetchHeader("Authorization", "Bearer fixture-token"), FetchHeader("Cookie", "fixture=yes"),
            FetchHeader("X-Tabbed", "one\ttwo"), FetchHeader("Host", "fixture.invalid")}
        let headers = List[FetchHeader](privateHeaders)
        headers.Add(FetchHeader("Accept", "text/plain"))
        headers.Add(FetchHeader("Accept-Language", "en"))
        headers.Add(FetchHeader("Accept-Encoding", "identity"))
        request.Headers = headers.ToArray()
        if status == 307 && !sameOrigin {
            let failure = await Assert.ThrowsAsync[HttpRequestException](() -> fetch.OpenAsync(request, token))
            Assert.Contains("cannot replay a body", failure.Message)
            Assert.False(second.Pending())
        } else {
            let replayed = allowReplay || sameOrigin
            let destination = if sameOrigin { source } else {
                ServeAsync(second, []string{Ok}, token, observe: lines -> forwarded.AddRange(lines),
                    expectedBody: if replayed { "payload" } else { nil })
            }
            let response = await fetch.SendAsync(request, token)
            Assert.Equal(200, response.Status)
            await destination
            Assert.StartsWith(if replayed { "POST " } else { "GET " }, forwarded[0])
            Assert.Contains("Accept: text/plain", forwarded)
            Assert.Contains("Accept-Language: en", forwarded)
            Assert.Contains("Accept-Encoding: identity", forwarded)
            for header in privateHeaders {
                let expected = "${header.Name}: ${header.Value}"
                if sameOrigin { Assert.Contains(expected, forwarded) }
                else {
                    if header.Name == "Host" { Assert.Contains("Host: ${second.LocalEndpoint}", forwarded) }
                    else { Assert.DoesNotContain(forwarded, line -> line.StartsWith("${header.Name}:", StringComparison.OrdinalIgnoreCase)) }
                }
            }
            if !replayed { Assert.DoesNotContain(forwarded, line -> line.StartsWith("Content-Length:")) }
        }
        await source
        for header in privateHeaders { Assert.Contains("${header.Name}: ${header.Value}", observed) }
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
            using let registration = fetch.Reserve()
            request.Registration = registration
            using let response = await fetch.OpenAsync(request, watchdog.Token)
            let pending = response.ReadAsync(([1]uint8).AsMemory(), watchdog.Token).AsTask()
            if cancel {
                await fetch.CancelAsync(registration.Id)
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

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func DisposingFetchCancelsHeaderWaitAndClosesOpenResponses(openBody bool) Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let token = watchdog.Token
        using let listener = Listen()
        let received = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let server = ObserveShutdownAsync(listener, received, openBody, token)
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), TimeProvider.System, _ -> nil, _ -> {})
        let request = FetchRequest(Uri("http://${listener.LocalEndpoint}/"))
        request.DisableConnectionReuse = openBody
        let opening = fetch.OpenAsync(request, CancellationToken.None)
        await received.Task.WaitAsync(token)
        if openBody {
            using let response = await opening.WaitAsync(token)
            fetch.Dispose()
            let _ = await Assert.ThrowsAsync[ObjectDisposedException](() ->
                response.ReadAsync(([1]uint8).AsMemory(), token).AsTask())
        } else {
            Assert.False(opening.IsCompleted)
            fetch.Dispose()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> opening.WaitAsync(token))
            Assert.True(opening.IsCanceled)
        }
        await server
    }

    @Fact
    public async func AsyncDisposalJoinsCancelledSendUntilItReleasesItsClient() Task {
        let watchdog = TimeSpan.FromSeconds(15)
        let handler = GatedSendHandler()
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), TimeProvider.System, _ -> nil, _ -> {},
            buildClient: _ -> HttpMessageInvoker(handler, true),
            signalShutdown: source -> {
                // Drain cancellation inline so only send cleanup can keep disposal pending.
                source.Cancel()
                return Task.CompletedTask
            })
        let opening = fetch.OpenAsync(FetchRequest(Uri("http://127.0.0.1/")), CancellationToken.None)
        var closing = Task.CompletedTask
        try {
            await handler.Entered.Task.WaitAsync(watchdog)
            await Task.Run(() -> fetch.Dispose()).WaitAsync(watchdog)
            closing = fetch.DisposeAsync().AsTask()
            Assert.True(handler.Cancelled.Task.IsCompletedSuccessfully)
            Assert.False(closing.IsCompleted)
            Assert.False(handler.Disposed.Task.IsCompleted)
        } finally {
            handler.Release.SetResult()
        }
        await closing.WaitAsync(watchdog)
        Assert.True(handler.Disposed.Task.IsCompletedSuccessfully)
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> opening.WaitAsync(watchdog))
    }

    @Fact
    public async func ShutdownClosesTransportBeforeProxyCallbacksFinishAndCancelsLateLease() Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let token = watchdog.Token
        using let listener = Listen()
        using let headerListener = Listen()
        using let releaseCallback = ManualResetEventSlim()
        let callbackStarted = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let proxyStarted = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseProxy = TaskCompletionSource[FetchProxyRoute?](TaskCreationOptions.RunContinuationsAsynchronously)
        let received = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let peerClosed = ObserveShutdownAsync(listener, received, true, token)
        let headerReceived = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let headerPeerClosed = ObserveShutdownAsync(headerListener, headerReceived, false, token)
        await using let fetch = EngineFetch(LaunchConfiguration(proxyMode: ProxyMode.Ambient), TimeProvider.System, _ -> nil, _ -> {},
            resolve: (_, _) -> { throw InvalidOperationException("Unexpected DNS query.") },
            proxyResolver: (_, cancellation) -> {
                let _ = cancellation.Register(() -> {
                    callbackStarted.SetResult()
                    releaseCallback.Wait(token)
                })
                proxyStarted.SetResult()
                return ValueTask[FetchProxyRoute?](releaseProxy.Task)
            })
        using let response = await fetch.OpenAsync(FetchRequest(Uri("http://${listener.LocalEndpoint}/")), token)
        let opening = fetch.OpenAsync(FetchRequest(Uri("http://${headerListener.LocalEndpoint}/")), CancellationToken.None)
        await headerReceived.Task.WaitAsync(token)
        let request = fetch.OpenAsync(FetchRequest(Uri("http://paused.invalid/")), CancellationToken.None)
        await proxyStarted.Task.WaitAsync(token)
        let starting = Task.Run(() -> fetch.Dispose())
        try {
            await callbackStarted.Task.WaitAsync(token)
            await starting.WaitAsync(token)
            await peerClosed
            await headerPeerClosed
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> opening.WaitAsync(token))
            Assert.True(opening.IsCanceled)
            Assert.False(fetch.DisposeAsync().IsCompleted)
        } finally {
            releaseProxy.TrySetResult(FetchProxyRoute(nil))
            releaseCallback.Set()
        }

        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> request.WaitAsync(token))
        Assert.True(request.IsCanceled)
        await fetch.DisposeAsync()
    }

    @Theory
    @InlineData("http://192.0.2.18:8080/", "192.0.2.0/24")
    @InlineData("http://[2001:db8::8]:8080/", "[2001:db8::]/32")
    @InlineData("http://[2001:db8::8]:8080/", "[2001:db8::8]:8080")
    @InlineData("http://[2001:db8::8]:8080/", "2001:db8::8")
    @InlineData("http://[::ffff:192.0.2.18]/", "::ffff:192.0.2.0/120")
    @InlineData("http://[::ffff:192.0.2.18]/", "192.0.2.0/24")
    @InlineData("http://192.0.2.18/", "::ffff:192.0.2.0/120")
    public async func NoProxyIpRulesBypassWithoutResolvingNames(target string, rule string) Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        using let request = MemoryStream()
        var dnsCalls = 0
        let url = Uri(target)
        let literal = IPAddress.Parse(url.IdnHost.Trim('[', ']'))
        let endpoint = if literal.IsIPv4MappedToIPv6 { literal.MapToIPv4() } else { literal }
        await using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System,
            key -> if key == "HTTP_PROXY" { "never-resolve.invalid:8000" } else if key == "NO_PROXY" { rule } else { nil },
            _ -> {}, resolve: (_, _) -> {
                dnsCalls++
                throw InvalidOperationException("Unexpected DNS lookup.")
            }, dial: (addresses, port, _) -> {
                Assert.Equal(endpoint, Assert.Single(addresses))
                Assert.Equal(url.Port, port)
                return ValueTask[Stream](ScriptedHttpStream(request))
            })
        Assert.Equal(200, (await fetch.SendAsync(FetchRequest(url), watchdog.Token)).Status)
        Assert.Equal(0, dnsCalls)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func EnvironmentProxySendsBasicBeforeAnyChallengeAndRegistersLogSecrets(connect bool) Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        using let proxy = Listen()
        let token = watchdog.Token
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let log = StringWriter()
        Assert.True(process.Logging.TryRegisterStderr(log))
        let encoded = Convert.ToBase64String(Encoding.UTF8.GetBytes("wire-user:wire:password"))
        let port = IPEndPoint(proxy.LocalEndpoint).Port
        let env = "http://wire-user:wire%3Apassword@127.0.0.1:$port"
        await using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System,
            key -> if key == "HTTP_PROXY" { env } else if key == "NO_PROXY" { "192.0.2.0/24, [2001:db8::]/32" } else { nil },
            _ -> {}, resolve: (_, _) -> { throw InvalidOperationException("Neither endpoint should need DNS.") },
            redaction: process.Redaction)
        let reply = if connect { "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n" } else { Ok }
        let serve = ServeAsync(proxy, []string{reply}, token, observe: lines -> {
            Assert.Equal(if connect { "CONNECT origin.invalid:443 HTTP/1.1" } else { "GET http://origin.invalid/resource HTTP/1.1" },
                lines[0])
            let prefix = "Proxy-Authorization: "
            Assert.Contains(lines, line -> line.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) &&
                line.Substring(prefix.Length) == "Basic " + encoded)
        })
        let scheme = if connect { "https" } else { "http" }
        let request = FetchRequest(Uri("$scheme://origin.invalid/resource"))
        if connect {
            let error = await Assert.ThrowsAsync[HttpRequestException](() -> fetch.OpenAsync(request, token))
            Assert.Equal(HttpStatusCode.BadGateway, error.StatusCode)
        } else {
            Assert.Equal(200, (await fetch.SendAsync(request, token)).Status)
        }
        await serve
        process.Logging.Write(RuntimeLogLevel.Info, "network", "proxy canary: wire-user wire:password wire%3Apassword $encoded")
        await process.Logging.StopStderrAsync()
        Assert.Contains("proxy canary: ****** ****** ****** ******", log.ToString())
        for secret in []string{"wire-user", "wire:password", "wire%3Apassword", encoded} { Assert.DoesNotContain(secret, log.ToString()) }
    }

    @Fact
    public async func AppleConnectCallbackPreservesProxyCertificateFailure() Task {
        let certificateFailure = AuthenticationException("The proxy certificate was rejected.")
        let inner = HttpRequestException(HttpRequestError.SecureConnectionError, "HTTPS proxy failed.", certificateFailure)
        let transport = SocketsHttpHandler{
            UseProxy: false, ConnectCallback: (_, _) -> ValueTask.FromException[Stream](inner)
        }
        using let handler = HttpMessageInvoker(FetchDialer.AppleFetchHandler(transport, true,
            HttpRequestOptionsKey[Uri]("fixture.target"), nil))
        using let request = HttpRequestMessage(HttpMethod.Get, "https://origin.invalid/")
        let error = await Assert.ThrowsAsync[HttpRequestException](() -> handler.SendAsync(request, CancellationToken.None))
        Assert.Equal(HttpRequestError.SecureConnectionError, error.HttpRequestError)
        Assert.Same(inner, error.InnerException)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func AuthenticatedConnectAfterKeepAliveFailureDoesNotLeakHeaderIntoTunnel(secureProxy bool) Task {
        if secureProxy && !OperatingSystem.IsMacOS() { return }
        using let proxy = Listen()
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let token = watchdog.Token
        using let rootKey = ECDsa.Create(ECCurve.NamedCurves.nistP256)
        using let leafKey = ECDsa.Create(ECCurve.NamedCurves.nistP256)
        let now = DateTimeOffset.UtcNow
        let issuer = CertificateRequest("CN=Fixture Proxy Test Root", rootKey, HashAlgorithmName.SHA256)
        issuer.CertificateExtensions.Add(X509BasicConstraintsExtension(true, false, 0, true))
        issuer.CertificateExtensions.Add(X509KeyUsageExtension(X509KeyUsageFlags.KeyCertSign, true))
        using let root = issuer.CreateSelfSigned(now.AddDays(-1), now.AddDays(2))
        let leaf = CertificateRequest("CN=origin.invalid", leafKey, HashAlgorithmName.SHA256)
        let san = SubjectAlternativeNameBuilder()
        san.AddDnsName("origin.invalid")
        san.AddIpAddress(IPAddress.Loopback)
        leaf.CertificateExtensions.Add(san.Build())
        using let issued = leaf.Create(root, now.AddHours(-1), now.AddDays(1), []uint8{1})
        using let withKey = issued.CopyWithPrivateKey(leafKey)
        using let certificate = X509CertificateLoader.LoadPkcs12(withKey.Export(X509ContentType.Pfx), nil)
        let path = Path.Combine(AppContext.BaseDirectory, "fixture-${Guid.NewGuid():N}.pem")
        File.WriteAllText(path, root.ExportCertificatePem())
        try {
            let port = IPEndPoint(proxy.LocalEndpoint).Port
            let serve = ServeConnectRetryAsync(proxy, certificate, secureProxy, token)
            let scheme = if secureProxy { "https" } else { "http" }
            await using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System,
                key -> if key == "HTTPS_PROXY" { "$scheme://retry-user:retry-password@127.0.0.1:$port" }
                    else if key == "SSL_CERT_FILE" { path } else { nil },
                _ -> {}, resolve: (_, _) -> { throw InvalidOperationException("Unexpected DNS lookup.") })
            let target = Uri("https://origin.invalid/resource")
            let error = await Assert.ThrowsAsync[HttpRequestException](() -> fetch.OpenAsync(FetchRequest(target), token))
            Assert.Equal(HttpStatusCode.BadGateway, error.StatusCode)
            let second = fetch.SendAsync(FetchRequest(target), token)
            await Task.WhenAll(serve, second)
            Assert.Equal(200, (await second).Status)
        } finally {
            File.Delete(path)
        }
    }

    private async func ServeConnectRetryAsync(proxy TcpListener, certificate X509Certificate2,
                                              secureProxy bool, token CancellationToken) Task {
        let checkConnect Action[[]string] = lines -> {
            Assert.Equal("CONNECT origin.invalid:443 HTTP/1.1", lines[0])
            let prefix = "Proxy-Authorization: "
            let encoded = Convert.ToBase64String(Encoding.UTF8.GetBytes("retry-user:retry-password"))
            Assert.Contains(lines, line -> line.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) &&
                line.Substring(prefix.Length) == "Basic " + encoded)
        }
        using let first = await proxy.AcceptTcpClientAsync(token)
        using let firstStream = first.GetStream()
        using let firstTls = if secureProxy { SslStream(firstStream) } else { nil }
        let options = SslServerAuthenticationOptions{ServerCertificate: certificate}
        if firstTls != nil { await firstTls.AuthenticateAsServerAsync(options, token) }
        await ReplyAsync((firstTls as Stream) ?? firstStream, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n", token, checkConnect, nil)
        // Leave the failed connection open on the proxy side during the second attempt.
        using let second = await proxy.AcceptTcpClientAsync(token)
        using let secondStream = second.GetStream()
        using let secondTls = if secureProxy { SslStream(secondStream) } else { nil }
        if secondTls != nil { await secondTls.AuthenticateAsServerAsync(options, token) }
        let tunnel = (secondTls as Stream) ?? secondStream
        await ReplyAsync(tunnel, "HTTP/1.1 200 Connection Established\r\n\r\n", token, checkConnect, nil)
        using let tls = SslStream(tunnel)
        await tls.AuthenticateAsServerAsync(options, token)
        await ReplyAsync(tls, Ok, token, lines -> {
            Assert.Equal("GET /resource HTTP/1.1", lines[0])
            Assert.DoesNotContain(lines, line -> line.StartsWith("Proxy-Authorization:", StringComparison.OrdinalIgnoreCase))
        }, nil)
    }

    @Theory
    @InlineData(false, 0, 0)
    @InlineData(true, 0, 0)
    @InlineData(false, 2, 2)
    @InlineData(true, 2, 2)
    @InlineData(false, 8193, 8192)
    @InlineData(true, 8193, 8192)
    public async func BodyLimitAllowsExactSizeAndClosesOversizeResponses(buffered bool, size int32, limit int32) Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let token = watchdog.Token
        using let listener = Listen()
        let oversized = size > limit
        let payload = String('x', size)
        let length = if oversized { size + 1 } else { size }
        let reply = "HTTP/1.1 200 OK\r\nContent-Length: $length\r\nConnection: close\r\n\r\n$payload"
        let server = if oversized { ServeOversizeAsync(listener, reply, token) } else { ServeAsync(listener, []string{reply}, token) }
        using let fetch = EngineFetch(LaunchConfiguration(offline: true), TimeProvider.System, _ -> nil, _ -> {})
        let url = Uri("http://${listener.LocalEndpoint}/")
        let request = FetchRequest(url)
        request.BodyLimitBytes = int64(limit)
        using let registration = fetch.Reserve("bounded-body")
        request.Registration = registration
        if buffered {
            if oversized {
                let failure = await Assert.ThrowsAsync[FetchBodyLimitException](() -> fetch.SendAsync(request, token))
                Assert.Contains("body limit exceeded", failure.Message)
            } else {
                let response = await fetch.SendAsync(request, token)
                Assert.Equal(payload, Encoding.ASCII.GetString(response.Body))
            }
        } else {
            using let response = await fetch.OpenAsync(request, token)
            let bytes = [8192]uint8
            using let body = MemoryStream()
            if oversized {
                let failure = await Assert.ThrowsAsync[FetchBodyLimitException](() -> ReadBodyAsync(response, body, bytes, token))
                Assert.Contains("body limit exceeded", failure.Message)
                Assert.True(body.Length > 0)
                let _ = await Assert.ThrowsAsync[ObjectDisposedException](() -> response.ReadAsync(bytes.AsMemory(), token).AsTask())
                // Reuse the alias before the caller disposes the stream.
                await AssertCancellationAliasReleasedAsync(fetch, url, token)
            } else {
                await ReadBodyAsync(response, body, bytes, token)
                Assert.Equal(payload, Encoding.ASCII.GetString(body.ToArray()))
            }
        }
        if buffered && oversized { await AssertCancellationAliasReleasedAsync(fetch, url, token) }
        await server
    }

    private async func ReadBodyAsync(response FetchStream, body MemoryStream, bytes []uint8, token CancellationToken) Task {
        for {
            let count = await response.ReadAsync(bytes.AsMemory(), token)
            if count == 0 { return }
            body.Write(bytes, 0, count)
        }
    }

    private async func AssertCancellationAliasReleasedAsync(fetch EngineFetch, url Uri, token CancellationToken) Task {
        let retry = FetchRequest(url)
        using let registration = fetch.Reserve("bounded-body")
        retry.Registration = registration
        let response = await fetch.SendAsync(retry, token)
        Assert.Equal("ok", Encoding.ASCII.GetString(response.Body))
    }

    private async func ObserveShutdownAsync(listener TcpListener, received TaskCompletionSource, openBody bool, token CancellationToken) Task {
        using let client = await listener.AcceptTcpClientAsync(token)
        using let network = client.GetStream()
        await ReplyAsync(network, if openBody { "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n" } else { "" },
            token, nil, nil)
        received.SetResult()
        await AssertPeerClosedAsync(network, token)
    }

    private async func ServeOversizeAsync(listener TcpListener, response string, token CancellationToken) Task {
        using let client = await listener.AcceptTcpClientAsync(token)
        using let network = client.GetStream()
        await ReplyAsync(network, response, token, nil, nil)
        await AssertPeerClosedAsync(network, token)
        await ServeAsync(listener, []string{Ok}, token)
    }

    private async func AssertPeerClosedAsync(network Stream, token CancellationToken) Task {
        try {
            let count = await network.ReadAsync(([1]uint8).AsMemory(), token)
            Assert.Equal(0, count)
        } catch (error IOException) when error.InnerException is SocketException socket &&
            (socket.SocketErrorCode == SocketError.ConnectionReset || socket.SocketErrorCode == SocketError.ConnectionAborted) {}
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
            // Supplemental and replacement bundles both trust the localhost-only certificate.
            for variable in []string{"NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"} {
                using let listener = Listen()
                let serve = ServeAsync(listener, []string{Ok}, watchdog.Token, certificate: certificate)
                var dials = 0
                using let fetch = EngineFetch(launch, TimeProvider.System, keyName ->
                    if keyName == variable { path } else if keyName == "HTTPS_PROXY" { "http://proxy.invalid:9" } else { nil },
                    keyName -> { throw InvalidOperationException(keyName) }, dial: (addresses, port, token) -> {
                        let _ = Interlocked.Increment(ref dials)
                        return DialLoopbackAsync(addresses, port, token)
                    })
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
                Assert.Equal(1, Volatile.Read(in dials))
                // With no caller Host header, the handshake reaches the peer and must fail on the IP literal name.
                let unnamed = ServeAsync(listener, []string{Ok}, watchdog.Token, certificate: certificate)
                let rejected = await Assert.ThrowsAsync[HttpRequestException](() ->
                    fetch.SendAsync(FetchRequest(Uri("https://127.0.0.1:${url.Port}/")), watchdog.Token))
                Assert.Equal(HttpRequestError.SecureConnectionError, rejected.HttpRequestError)
                let _ = Assert.IsType[AuthenticationException](rejected.InnerException)
                try { await unnamed }
                catch (AuthenticationException) {}
                catch (IOException) {}
                Assert.Equal(2, Volatile.Read(in dials))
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
                                  expectedBody string? = nil, protocols SslProtocols = SslProtocols.None) Task {
        for reply in replies {
            using let client = await listener.AcceptTcpClientAsync(token)
            using let network = client.GetStream()
            if certificate != nil {
                using let tls = SslStream(network)
                await tls.AuthenticateAsServerAsync(SslServerAuthenticationOptions{ServerCertificate: certificate,
                    EnabledSslProtocols: protocols}, token)
                await ReplyAsync(tls, reply, token, observe, expectedBody)
            } else {
                await ReplyAsync(network, reply, token, observe, expectedBody)
                if hold != nil { await hold.WaitAsync(token) }
            }
        }
    }

    private async func ReplyAsync(stream Stream, response string, token CancellationToken,
                                  observe Action[[]string]?, expectedBody string?, beforeReply Task? = nil) Task {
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
        if beforeReply != nil { await beforeReply.WaitAsync(token) }
        await stream.WriteAsync(Encoding.ASCII.GetBytes(response).AsMemory(), token)
    }

    private sealed class FlushTimeoutStream : MemoryStream {
        public override func FlushAsync(token CancellationToken) Task -> Task.FromException(TimeoutException("flush"))
    }

    private sealed class ScriptedHttpStream(request MemoryStream, reply string = Ok, observeWrite Action? = nil)
        : MemoryStream(Encoding.ASCII.GetBytes(reply), false) {
        public override prop CanWrite bool -> true
        public override func Write(buffer []uint8, offset int32, count int32) { request.Write(buffer, offset, count) }
        public override func WriteAsync(buffer ReadOnlyMemory[uint8], token CancellationToken) ValueTask {
            if let observe = observeWrite {
                request.Write(buffer.Span)
                observe()
                return ValueTask.CompletedTask
            }
            return request.WriteAsync(buffer, token)
        }
    }

    private sealed class FixtureHandler : HttpMessageHandler {
        protected override func SendAsync(message HttpRequestMessage, token CancellationToken) Task[HttpResponseMessage] ->
            throw NotSupportedException()
    }

    private sealed class GatedSendHandler : HttpMessageHandler {
        internal let Entered TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Cancelled TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Release TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Disposed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        protected override async func SendAsync(message HttpRequestMessage, token CancellationToken) Task[HttpResponseMessage] {
            using let registration = token.Register(() -> Cancelled.SetResult())
            Entered.SetResult()
            await Release.Task.ConfigureAwait(false)
            token.ThrowIfCancellationRequested()
            throw InvalidOperationException("The send was not cancelled.")
        }

        protected override func Dispose(disposing bool) {
            if disposing { Disposed.SetResult() }
            base.Dispose(disposing)
        }
    }

    private sealed class BlockingDisposeStream(entered TaskCompletionSource, release ManualResetEventSlim) : MemoryStream {
        protected override func Dispose(disposing bool) {
            if disposing {
                entered.SetResult()
                release.Wait()
            }
            base.Dispose(disposing)
        }
    }
}
