package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Network
import Galaxy.Base.Redaction
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Linq
import System.Net.Http
import System.Net.Http.Headers
import System.Net.Sockets
import System.Security.Cryptography
import System.Text
import System.Threading
import System.Threading.Tasks

internal sealed class ProviderHttpConfigurationException(message string) : Exception(message)
internal data class ProviderWireRead(BufferedJson string?, Error WireError?, CloseNotify SseCloseNotify)

// A turn snapshots networking settings; the engine owns the lazy client pool.
internal sealed class ProviderHttpClient {
    private let fetch EngineFetch
    private let proxy FetchProxyEnvironment
    private let headersMs int32
    private let bodyLimit int64
    private let credentialCommand ProviderCredentialCommand?
    private let replay bool
    internal let NetworkingId string

    internal init(fetch EngineFetch, proxy FetchProxyEnvironment, trustFingerprint string, read Func[string, string?],
                  credentialCommand ProviderCredentialCommand? = nil, replay bool = false) {
        this.fetch = fetch
        this.proxy = proxy
        this.credentialCommand = credentialCommand
        this.replay = replay
        headersMs = int32(ReadPositive(read, EnvironmentKnobRegistry.NativeHttpTimeoutName, 600000, int32.MaxValue))
        bodyLimit = ReadPositive(read, EnvironmentKnobRegistry.LlmResponseMaxBytesName, 134217728, int64.MaxValue)
        // Length-prefixed fields distinguish absent, empty, and delimiter-containing values.
        using let bytes = MemoryStream()
        using let writer = BinaryWriter(bytes, Encoding.UTF8, leaveOpen: true)
        for value in []string?{proxy.HttpProxy, proxy.HttpsProxy, proxy.NoProxy, trustFingerprint} {
            writer.Write(value != nil)
            if value != nil { writer.Write(value) }
        }
        NetworkingId = Convert.ToHexString(SHA256.HashData(bytes.GetBuffer().AsSpan(0, int32(bytes.Length))))
    }

    // Keep the configuration alive through response consumption and diagnostics.
    internal func OpenAsync(config ProviderConfiguration, url Uri, method HttpMethod, headers IEnumerable[FetchHeader],
                            body ReadOnlyMemory[uint8]?, cancellation CancellationToken) Task[ProviderHttpResponse] {
        RequireLive()
        return OpenRegisteredAsync(config, url, method, config.BuildHeaders(url, headers), body, cancellation)
    }

    internal async func OpenRegisteredAsync(config ProviderConfiguration, url Uri, method HttpMethod, headers []FetchHeader,
                                           body ReadOnlyMemory[uint8]?, token CancellationToken,
                                           requestRegistration FetchCancellation.Registration? = nil,
                                           dispatchState ModelDispatchState? = nil,
                                           freshConnection bool = false,
                                           refreshedCredential FetchHeader? = nil) Task[ProviderHttpResponse] {
        config.RequireRequestOrigin(url)
        RequireLive()
        fetch.Admission.Demand(url)
        using let acquired = await (if refreshedCredential == nil { AcquireAsync(config, url, token, requestRegistration) }
            else { Task.FromResult[AcquiredProviderCredential?](nil) }).ConfigureAwait(false)
        let credential = refreshedCredential ?? acquired?.Header
        let requestHeaders = if credential == nil { headers } else {
            let updated = Dictionary[string, FetchHeader](StringComparer.OrdinalIgnoreCase)
            ProviderHeaders.Apply(updated, headers)
            updated[credential.Name] = credential
            updated.Values.ToArray()
        }
        let registration = config.RegisterRequestCredentials(requestHeaders)
        try {
            let pending = OpenAsync(url, method, requestHeaders, body, token, requestRegistration, dispatchState,
                freshConnection)
            let response = await pending.ConfigureAwait(false)
            response.RetainCredentials(registration, if response.Status == 401 { credential?.Value } else { nil })
            return response
        } catch (Exception) {
            registration.Dispose()
            rethrow
        }
    }

    private func RequireLive() {
        if replay { throw ProviderHttpConfigurationException("Replay model dispatch is not available.") }
    }

    internal async func RefreshCredentialAsync(config ProviderConfiguration, url Uri, response ProviderHttpResponse,
                                                token CancellationToken) Task[AcquiredProviderCredential?] {
        let rejected = response.RejectedCommandCredential
        if rejected == nil { return nil }
        token.ThrowIfCancellationRequested()
        var candidate AcquiredProviderCredential? = nil
        try {
            candidate = await AcquireAsync(config, url, token, nil).ConfigureAwait(false)
        } catch (ProviderHttpConfigurationException) {
            token.ThrowIfCancellationRequested()
            return nil
        }
        if token.IsCancellationRequested {
            candidate?.Dispose()
            token.ThrowIfCancellationRequested()
        }
        if candidate?.Header.Value != rejected { return candidate }
        candidate?.Dispose()
        return nil
    }

    internal async func AcquireAsync(config ProviderConfiguration, url Uri, token CancellationToken,
                                     registration FetchCancellation.Registration? = nil) Task[AcquiredProviderCredential?] {
        if config.ApiKeyCommand == nil { return nil }
        config.RequireRequestOrigin(url)
        RequireLive()
        fetch.Admission.Demand(url)
        let command = credentialCommand ?? throw ProviderCredentialCommand.Failure()
        using let lifetime = CancellationTokenSource.CreateLinkedTokenSource(token, registration?.Token ?? CancellationToken.None)
        return await command.AcquireAsync(config, url, lifetime.Token).ConfigureAwait(false)
    }

    // The caller owns credential acquisition and its redaction leases.
    internal async func OpenAsync(url Uri, method HttpMethod, headers IEnumerable[FetchHeader],
                                  body ReadOnlyMemory[uint8]?, cancellation CancellationToken,
                                  registration FetchCancellation.Registration? = nil,
                                  dispatchState ModelDispatchState? = nil,
                                  freshConnection bool = false) Task[ProviderHttpResponse] {
        let normalized = Dictionary[string, FetchHeader](StringComparer.OrdinalIgnoreCase)
        ProviderHeaders.Apply(normalized, headers)
        let request = FetchRequest(url)
        request.Method = method
        request.Headers = normalized.Values.ToArray()
        // A non-null content object prevents the handler from replaying a sent, bodyless write.
        request.Body = if body == nil && (method == HttpMethod.Post || method == HttpMethod.Patch) {
            ReadOnlyMemory[uint8].Empty
        } else { body }
        request.Redirect = FetchRedirect.SameOrigin
        request.TimeoutMs = headersMs
        request.HeadersTimeoutOnly = true
        request.BodyLimitBytes = bodyLimit
        request.Decompress = true
        request.NetworkingId = NetworkingId
        request.ProxyEnv = proxy
        request.Registration = registration
        request.DispatchState = dispatchState
        request.DisableConnectionReuse = freshConnection
        request.TrackUpload = true
        let sanitizer = ProviderErrorSanitizer()
        request.ObserveHop = sanitizer.Observe
        try {
            let pending = fetch.OpenAsync(request, cancellation)
            let response = await pending.ConfigureAwait(false)
            try { return ProviderHttpResponse(response, sanitizer) }
            catch (Exception) {
                response.Dispose()
                rethrow
            }
        } catch (error FetchProxyConfigurationException) {
            throw ProviderHttpConfigurationException(error.Message)
        } catch (error Exception) when (ProviderUploadTimeoutException.IsWriteTimeout(error)) {
            cancellation.ThrowIfCancellationRequested()
            throw ProviderUploadTimeoutException()
        } catch (error HttpRequestException) {
            // Platform exception text can include invalid wire data. Keep the error code, not that text.
            let failure = ClassifyHttp(error, error.HttpRequestError, "Provider HTTP request failed.")
            let sanitized = HttpRequestException(error.HttpRequestError, failure.Message, nil, error.StatusCode)
            sanitized.Data[typeof(TransportFailure)] = failure
            throw sanitized
        } catch (error OperationCanceledException) {
            throw OperationCanceledException(TransportFailure.Classify("", cancelled: true).Message, error.CancellationToken)
        } catch (TimeoutException) {
            throw TimeoutException("Provider HTTP request timed out.")
        }
    }

    internal func Reserve(cancellationId string? = nil, owner ConnectionScope? = nil,
                          run CancellationTokenSource? = nil) FetchCancellation.Registration ->
        fetch.Reserve(cancellationId, owner, run)

    shared {
        internal func ClassifyHttp(error Exception, kind HttpRequestError, message string) TransportFailure {
            if error.InnerException is TlsVersionUnsupportedException version { return version.ToTransportFailure() }
            var inner Exception? = error
            while inner != nil && !(inner is SocketException) { inner = inner.InnerException }
            let socket = if inner is SocketException failure { failure.SocketErrorCode }
                else if kind == HttpRequestError.NameResolutionError { SocketError.HostNotFound } else { nil }
            return TransportFailure.Classify(message, configuration: kind == HttpRequestError.SecureConnectionError ||
                kind == HttpRequestError.ConfigurationLimitExceeded ||
                kind == HttpRequestError.VersionNegotiationError, socket: socket,
                connect: kind == HttpRequestError.NameResolutionError || kind == HttpRequestError.ConnectionError)
        }
    }

    private func ReadPositive(read Func[string, string?], name string, fallback int64, maximum int64) int64 {
        let value = read(name)
        if string.IsNullOrWhiteSpace(value) { return fallback }
        if int64.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out let parsed) &&
            parsed > 0 && parsed <= maximum { return parsed }
        throw ProviderHttpConfigurationException("$name must be a positive integer in range.")
    }
}

internal sealed class ProviderHttpResponse : IDisposable {
    shared {
        internal func FromWire(url Uri, status System.Net.HttpStatusCode, headers IEnumerable[FetchHeader],
                               body Stream, responseOrigin string? = nil) ProviderHttpResponse {
            let message = HttpResponseMessage(status)
            message.Content = StreamContent(body)
            try {
                for field in headers {
                    if !message.Headers.TryAddWithoutValidation(field.Name, field.Value) {
                        let _ = message.Content.Headers.TryAddWithoutValidation(field.Name, field.Value)
                    }
                }
                return ProviderHttpResponse(FetchStream(url, message, body, nil), responseOrigin: responseOrigin ?? "synthetic")
            } catch (Exception) {
                message.Dispose()
                rethrow
            }
        }
    }

    private let stream FetchStream
    private let sanitizer ProviderErrorSanitizer
    private var credentials IDisposable? = nil
    internal prop RejectedCommandCredential string? { get; private set; }
    internal let Status int32
    internal let Headers IReadOnlyDictionary[string, []string]
    internal let ResponseOrigin string?
    internal prop RequestId int64 -> stream.RequestId
    internal prop BodyStarted bool -> stream.BodyStarted
    internal prop Metadata ResponseMetadata -> ResponseMetadata(Headers)

    internal init(stream FetchStream, sanitizer ProviderErrorSanitizer? = nil, responseOrigin string? = nil) {
        if stream.HasContentEncoding {
            throw ProviderHttpConfigurationException("Provider response has an unsupported or stacked content encoding.")
        }
        this.stream = stream
        this.sanitizer = sanitizer ?? ProviderErrorSanitizer()
        ResponseOrigin = responseOrigin
        Status = stream.Status
        let grouped = Dictionary[string, List[string]](StringComparer.Ordinal)
        for header in stream.Headers {
            let name = header.Name.ToLowerInvariant()
            if grouped.TryGetValue(name, out let values) {
                values.Add(header.Value)
            } else {
                grouped.Add(name, List[string]{header.Value})
            }
        }
        let normalized = Dictionary[string, []string](StringComparer.Ordinal)
        for field in grouped {
            normalized.Add(field.Key, if field.Key == "set-cookie" { field.Value.ToArray() }
                else { []string{string.Join(", ", field.Value)} })
        }
        Headers = normalized
    }

    internal func SanitizeError(text string, filter RedactionFilter) string -> sanitizer.Redact(text, filter)

    internal async func ReadAsync(buffer Memory[uint8], cancellation CancellationToken) ValueTask[int32] {
        try { return await stream.ReadAsync(buffer, cancellation).ConfigureAwait(false) }
        catch (FetchBodyLimitException) {
            throw ProviderHttpConfigurationException("Provider response exceeds GALAXY_LLM_RESPONSE_MAX_BYTES.")
        } catch (error HttpRequestException) {
            let failure = ProviderHttpClient.ClassifyHttp(error, error.HttpRequestError, "Provider HTTP body read failed.")
            let sanitized = HttpRequestException(error.HttpRequestError, failure.Message, nil, error.StatusCode)
            sanitized.Data[typeof(TransportFailure)] = failure
            throw sanitized
        } catch (error HttpIOException) {
            let failure = ProviderHttpClient.ClassifyHttp(error, error.HttpRequestError, "Provider HTTP body read failed.")
            let sanitized = HttpIOException(error.HttpRequestError, failure.Message, nil)
            sanitized.Data[typeof(TransportFailure)] = failure
            throw sanitized
        } catch (error IOException) {
            let failure = ProviderHttpClient.ClassifyHttp(error, HttpRequestError.Unknown, "Provider HTTP body read failed.")
            let sanitized = IOException(failure.Message)
            sanitized.Data[typeof(TransportFailure)] = failure
            throw sanitized
        } catch (error OperationCanceledException) {
            throw OperationCanceledException(TransportFailure.Classify("", cancelled: true).Message, error.CancellationToken)
        } catch (TimeoutException) {
            throw TimeoutException("Provider HTTP response body deadline expired.")
        }
    }

    internal async func ReadErrorBodyAsync(cancellation CancellationToken) Task[string] {
        using let body = MemoryStream()
        let bytes = [8192]uint8
        for {
            let count = await ReadAsync(bytes.AsMemory(), cancellation).ConfigureAwait(false)
            if count == 0 { break }
            body.Write(bytes, 0, count)
        }
        return DecodeErrorBody(body.GetBuffer(), int32(body.Length))
    }

    internal async func ReadWireErrorAsync(cancellation CancellationToken) Task[WireError] {
        var body string? = nil
        try {
            let pending = ReadErrorBodyAsync(cancellation)
            body = await pending.ConfigureAwait(false)
        } catch (IOException) { }
          catch (HttpRequestException) { }
          catch (TimeoutException) { }
          catch (ProviderHttpConfigurationException) { }
        cancellation.ThrowIfCancellationRequested()
        return WireError(Status, Headers, body)
    }

    internal async func ReadWireAsync(parser SseParser, onEvent Func[SseEvent, ValueTask],
                                      cancellation CancellationToken, isComplete Func[bool]? = nil) Task[ProviderWireRead] {
        let successful = Status >= 200 && Status < 300
        let contentType = if Headers.TryGetValue("content-type", out let field) { field[0] } else { nil }
        if !successful {
            let pending = ReadWireErrorAsync(cancellation)
            let error = await pending.ConfigureAwait(false)
            return ProviderWireRead(nil, error, SseCloseNotify.Unknown)
        }
        if ResponseMetadata.IsBufferedCompletion(Status, contentType) {
            let pending = ReadErrorBodyAsync(cancellation)
            let body = await pending.ConfigureAwait(false)
            return ProviderWireRead(body, nil, SseCloseNotify.Unknown)
        }
        let bytes = [8192]uint8
        while !parser.IsStopped {
            let pending = ReadAsync(bytes.AsMemory(), cancellation)
            let count = await pending.ConfigureAwait(false)
            if count == 0 {
                if let error = parser.EndInput() {
                    return ProviderWireRead(nil, WireError(Status, Headers, error.Data, midStream: true), SseCloseNotify.Unknown)
                }
                break
            }
            let (frames, overflow) = ParseChunk(parser, bytes.AsSpan(0, count))
            for frame in frames {
                cancellation.ThrowIfCancellationRequested()
                if frame.Kind == SseEventKind.ApiError {
                    return ProviderWireRead(nil, WireError(Status, Headers, frame.Data, midStream: true), SseCloseNotify.Unknown)
                }
                let delivery = onEvent(frame)
                await delivery.ConfigureAwait(false)
                if isComplete?.Invoke() == true { return ProviderWireRead(nil, nil, SseCloseNotify.Unknown) }
            }
            if overflow != nil {
                cancellation.ThrowIfCancellationRequested()
                throw overflow
            }
        }
        return ProviderWireRead(nil, nil, SseCloseNotify.Unknown)
    }

    private func ParseChunk(parser SseParser, bytes ReadOnlySpan[uint8]) (IReadOnlyList[SseEvent], SseLimitException?) {
        try { return (parser.Push(bytes), nil) }
        catch (error SseLimitException) { return (error.CompletedFrames, error) }
    }

    private func DecodeErrorBody(bytes []uint8, length int32) string {
        if Headers.TryGetValue("content-type", out let field) && MediaTypeHeaderValue.TryParse(field[0], out let media) {
            if let declared = media.CharSet {
                let charset = declared.Trim('"')
                if string.Equals(charset, "utf-16", StringComparison.OrdinalIgnoreCase) {
                    if length >= 2 {
                        if bytes[0] == 0xff && bytes[1] == 0xfe { return Encoding.Unicode.GetString(bytes, 2, length - 2) }
                        if bytes[0] == 0xfe && bytes[1] == 0xff { return Encoding.BigEndianUnicode.GetString(bytes, 2, length - 2) }
                    }
                    return Encoding.BigEndianUnicode.GetString(bytes, 0, length)
                }
                return ErrorEncoding(charset).GetString(bytes, 0, length)
            }
        }
        return Encoding.UTF8.GetString(bytes, 0, length)
    }

    private func ErrorEncoding(charset string) Encoding {
        try { return Encoding.GetEncoding(charset) }
        catch (error Exception) when (error is ArgumentException || error is NotSupportedException) {
            let codePages = CodePagesEncodingProvider.Instance
            return codePages.GetEncoding(charset) ?? Encoding.UTF8
        }
    }

    internal func RetainCredentials(registration IDisposable, rejectedCommandCredential string?) {
        credentials = registration
        RejectedCommandCredential = rejectedCommandCredential
    }

    public func Dispose() {
        try { stream.Dispose() }
        finally {
            RejectedCommandCredential = nil
            Interlocked.Exchange(ref credentials, nil)?.Dispose()
        }
    }
}
