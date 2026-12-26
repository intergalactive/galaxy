package Galaxy.Base.Network

import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.Collections.ObjectModel
import System.Globalization
import System.Net.Http
import System.Net.Http.Headers
import System.Net.Sockets
import System.Threading
import System.Text.Json

public sealed class ResponseMetadata {
    public let Headers IReadOnlyDictionary[string, string]
    public prop RequestId string? -> Get("x-request-id")

    public init(headers IReadOnlyDictionary[string, []string], githubCopilot bool = false) {
        let captured = Dictionary[string, string](StringComparer.OrdinalIgnoreCase)
        var anthropic string? = nil
        var github string? = nil
        for field in headers {
            let name = field.Key.ToLowerInvariant()
            let value = string.Join(", ", field.Value)
            if name == "request-id" && !string.IsNullOrWhiteSpace(value) { anthropic = value }
            else if name == "x-github-request-id" && !string.IsNullOrWhiteSpace(value) { github = value }
            else if name == "x-request-id" || name == "retry-after" || name == "retry-after-ms" ||
                name == "x-should-retry" || (githubCopilot && name.StartsWith("x-quota-snapshot-", StringComparison.Ordinal)) {
                captured[name] = value
            }
        }
        if (!captured.TryGetValue("x-request-id", out let primary) || string.IsNullOrWhiteSpace(primary)) &&
            (anthropic ?? github) is string alias {
            captured["x-request-id"] = alias
        }
        Headers = ReadOnlyDictionary[string, string](captured)
    }

    public func Get(name string) string? ->
        if Headers.TryGetValue(name, out let value) && !string.IsNullOrWhiteSpace(value) { value } else { nil }

    shared {
        public func IsBufferedCompletion(status int32, contentType string?) bool ->
            status >= 200 && status < 300 && contentType != nil &&
            MediaTypeHeaderValue.TryParse(contentType, out let media) &&
            string.Equals(media.MediaType, "application/json", StringComparison.OrdinalIgnoreCase)
    }
}

public data class WireCause(Message string, Code string?)

public sealed class WireError {
    public let Category string
    public let Message string
    public let Status int32?
    public let Headers IReadOnlyDictionary[string, []string]?
    public let RequestId string?
    public let Error JsonElement?
    public let Code string?
    public let Param string?
    public let Type string?
    public let Cause WireCause?
    public let StructuredMessage string?
    public let TopLevelMessage string?
    public let DetailsCode string?
    internal let EmbeddedMessage string?
    internal let UnstructuredBody string?
    internal prop EnvelopeMessage string? -> if let envelope = Error { Field(envelope, "message") } else { nil }

    public init(status int32?, headers IReadOnlyDictionary[string, []string]?, body string?, cause WireCause? = nil,
                midStream bool = false, transport TransportFailure? = nil, githubCopilot bool = false) {
        let root = Parse(body)
        let embedded = FindEmbedded(root, body)
        let nested = ReadEnvelopes(root)
        let recovered = ReadEnvelopes(embedded.Body)
        let reportedStatus = ReadStatus(root) ?? embedded.Status ?? ReadStatus(embedded.Body)
        let responseStatus = if status == 0 { nil } else { status }
        Status = if responseStatus == nil || (midStream && status >= 200 && status < 300) {
            reportedStatus ?? responseStatus
        } else { responseStatus }
        Headers = headers
        Cause = cause
        RequestId = if headers == nil { nil } else { ResponseMetadata(headers, githubCopilot).RequestId }
        Category = if transport?.Kind == TransportFailureKind.Cancelled { "user_abort" }
            else if transport?.Kind == TransportFailureKind.Timeout { "connection_timeout" }
            else if midStream { "api_error" } else { Categorize(Status, headers != nil) }
        let envelope = Member(root, "error")
        let recoveredEnvelope = Member(embedded.Body, "error")
        Error = if envelope.ValueKind == JsonValueKind.Object { envelope }
            else if recoveredEnvelope.ValueKind == JsonValueKind.Object { recoveredEnvelope } else { nil }
        Code = nested.Code ?? Field(root, "code") ?? recovered.Code ?? Field(embedded.Body, "code")
        Param = nested.Param ?? Field(root, "param") ?? recovered.Param ?? Field(embedded.Body, "param")
        Type = nested.Type ?? recovered.Type ?? Field(embedded.Body, "type") ?? Field(root, "type")
        DetailsCode = nested.DetailsCode ?? recovered.DetailsCode
        StructuredMessage = nested.Message
        TopLevelMessage = ExtractMessage(Field(root, "message"))
        EmbeddedMessage = recovered.Message ?? ExtractMessage(Field(embedded.Body, "message"))
        let detail = StructuredMessage ?? TopLevelMessage
        let prefix = Status?.ToString(CultureInfo.InvariantCulture)
        UnstructuredBody = if root.ValueKind == JsonValueKind.Undefined && embedded.Body.ValueKind == JsonValueKind.Undefined {
            body
        } else { nil }
        let message = if Category == "user_abort" { InterfaceStrings.Format(StringKeys.S05_006) }
            else if string.IsNullOrWhiteSpace(detail) {
                if prefix == nil { InterfaceStrings.Format(StringKeys.S06_087, 1) }
                else { InterfaceStrings.Format(StringKeys.S06_087, []StringSlot{StringSlot("status", prefix)}) }
            } else if prefix == nil { detail } else { "$prefix $detail" }
        let suffix = "(Request ID: $RequestId)"
        Message = if Category == "user_abort" || RequestId == nil || message.IndexOf(suffix, StringComparison.Ordinal) >= 0 {
            message
        } else { "$message $suffix" }
    }

    shared {
    public func Categorize(status int32?, hasHeaders bool) string {
        if !hasHeaders || status == nil || status == 0 { return "connection" }
        return switch status.Value {
            case 400: "bad_request"
            case 401: "authentication"
            case 403: "permission_denied"
            case 404: "not_found"
            case 409: "conflict"
            case 422: "unprocessable_entity"
            case 429: "rate_limit"
            default: if status.Value >= 500 { "internal_server" } else { "other" }
        }
    }
    }

    private func ReadEnvelopes(root JsonElement) EnvelopeFields {
        var message string? = nil
        var code string? = nil
        var param string? = nil
        var kind string? = nil
        var details string? = nil
        var current = Member(root, "error")
        for depth in 0 ... 4 {
            if current.ValueKind != JsonValueKind.Object { break }
            message = ExtractMessage(Field(current, "message")) ?? message
            code = Field(current, "code") ?? code
            param = Field(current, "param") ?? param
            kind = Field(current, "type") ?? kind
            details = Field(Member(current, "details"), "error_code") ?? details
            current = Member(current, "error")
        }
        return EnvelopeFields(message, code, param, kind, details)
    }

    private func FindEmbedded(root JsonElement, body string?) EmbeddedError {
        var current = root
        for depth in 0 ... 5 {
            if current.ValueKind != JsonValueKind.Object { break }
            let parsed = Embedded(Field(current, "message"))
            if parsed.Body.ValueKind == JsonValueKind.Object { return parsed }
            current = Member(current, "error")
        }
        return if root.ValueKind == JsonValueKind.Undefined { Embedded(body) } else { default(EmbeddedError) }
    }

    private func Embedded(message string?) EmbeddedError {
        if message == nil || message.Length > 16 * 1024 { return default(EmbeddedError) }
        let remainder = WrappedRemainder(message.TrimStart())
        if remainder == nil || remainder.StartsWith("\"", StringComparison.Ordinal) || remainder.StartsWith("[", StringComparison.Ordinal) {
            return default(EmbeddedError)
        }
        let start = ContainerStart(message)
        if start < 0 || message[start] != '{' { return default(EmbeddedError) }
        let json = Parse(message.Substring(start), 16)
        if json.ValueKind != JsonValueKind.Object { return default(EmbeddedError) }
        let prefix = message.Substring(0, start).Trim().TrimEnd(':').TrimEnd()
        let code = if prefix.StartsWith("HTTP ", StringComparison.OrdinalIgnoreCase) { prefix.Substring(5).TrimStart() } else { prefix }
        let status = if code.Length == 3 && int32.TryParse(code, NumberStyles.None, CultureInfo.InvariantCulture, out let value) &&
            value >= 100 && value <= 599 { value } else { nil }
        return EmbeddedError(status, json)
    }

    private func ExtractMessage(message string?) string? {
        if message == nil || ContainerStart(message) >= 0 { return nil }
        let remainder = WrappedRemainder(message.TrimStart())
        return if remainder == nil || IsSerializedValue(remainder) { nil } else { message }
    }

    private func WrappedRemainder(text string) string? {
        var remainder = text
        for depth in 0 ... 4 {
            if IsSerializedValue(remainder) { return remainder }
            guard let body = AfterWrapper(remainder) else { return remainder }
            remainder = body.TrimStart()
        }
        return nil
    }

    private func AfterWrapper(text string) string? {
        let statusOffset = if text.StartsWith("HTTP ", StringComparison.OrdinalIgnoreCase) { 5 } else { 0 }
        let end = statusOffset + 3
        if text.Length > end && char.IsAsciiDigit(text[statusOffset]) && char.IsAsciiDigit(text[statusOffset + 1]) &&
            char.IsAsciiDigit(text[statusOffset + 2]) && (text[end] == ':' || char.IsWhiteSpace(text[end])) {
            let afterStatus = text.Substring(end).TrimStart()
            if afterStatus.StartsWith(":", StringComparison.Ordinal) { return afterStatus.Substring(1) }
            return afterStatus
        }
        let colon = text.IndexOf(':')
        return if colon < 0 || text.AsSpan(0, colon).IndexOfAny('"', '{', '[') >= 0 ||
            text.AsSpan(colon).StartsWith("://".AsSpan(), StringComparison.Ordinal) { nil } else { text.Substring(colon + 1) }
    }

    private func IsSerializedValue(text string) bool {
        if text.Length == 0 { return false }
        let first = text[0]
        if first is ('{' or '[' or '"') { return true }
        if first != '-' && !char.IsAsciiDigit(first) { return text.TrimEnd() is ("true" or "false" or "null") }
        try {
            using let _ = JsonDocument.Parse(text)
            return true
        } catch (JsonException) { return false }
    }

    private func ContainerStart(text string) int32 {
        var offset = 0
        while offset < text.Length {
            let match = text.AsSpan(offset).IndexOfAny('{', '[')
            if match < 0 { break }
            let start = offset + match
            if text[start] == '{' { return start }
            let end = text.IndexOf(']', start + 1)
            // Field paths such as messages[1].role and IPv6 URL hosts are not JSON arrays.
            if end <= start + 1 || !(IsIndexedField(text, start, end) ||
                (start >= 3 && text.AsSpan(start - 3, 3).SequenceEqual("://".AsSpan()) &&
                 Uri.CheckHostName(text.Substring(start, end - start + 1)) == UriHostNameType.IPv6)) {
                return start
            }
            offset = end + 1
        }
        return -1
    }

    private func IsIndexedField(text string, start int32, end int32) bool {
        if start == 0 || end + 2 >= text.Length || !char.IsAsciiLetterOrDigit(text[start - 1]) ||
            text[end + 1] != '.' || !char.IsAsciiLetter(text[end + 2]) { return false }
        for i in start + 1 ... end {
            if !char.IsAsciiDigit(text[i]) { return false }
        }
        return true
    }

    private func Parse(text string?, maxDepth int32 = 0) JsonElement {
        if string.IsNullOrWhiteSpace(text) || !text.TrimStart().StartsWith("{", StringComparison.Ordinal) {
            return default(JsonElement)
        }
        try {
            using let json = JsonDocument.Parse(text, JsonDocumentOptions{MaxDepth: maxDepth})
            return json.RootElement.Clone()
        } catch (JsonException) { return default(JsonElement) }
    }

    private func ReadStatus(json JsonElement) int32? {
        let value = Member(json, "status")
        return if value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out let status) &&
            status >= 100 && status <= 599 { status } else { nil }
    }

    private func Member(json JsonElement, name string) JsonElement ->
        if json.ValueKind == JsonValueKind.Object && json.TryGetProperty(name, out let value) { value } else { default(JsonElement) }

    private func Field(json JsonElement, name string) string? {
        let value = Member(json, name)
        if value.ValueKind != JsonValueKind.String { return nil }
        try {
            let text = value.GetString()
            return if string.IsNullOrWhiteSpace(text) { nil } else { text }
        } catch (InvalidOperationException) { return nil }
    }

    private data struct EmbeddedError(Status int32?, Body JsonElement)
    private data struct EnvelopeFields(Message string?, Code string?, Param string?, Type string?, DetailsCode string?)
}

public enum TransportFailureKind { Configuration, Timeout, Connection, Cancelled, TlsVersionUnsupported }

public data class TransportFailure(Kind TransportFailureKind, Message string, Errno string?, ConnectStage bool) {
    shared {
    public func Classify(message string, configuration bool = false, timeout bool = false,
                                cancelled bool = false, socket SocketError? = nil, connect bool = false) TransportFailure {
        let text = message.ToLowerInvariant()
        let errno = SocketErrno(socket) ?? MessageErrno(text)
        let stage = connect || errno == "EADDRINUSE" || errno == "ENOBUFS" || Has(text, "client error (connect)") ||
            Has(text, "connect-stage") || Has(text, "tcp connect error") || Has(text, "tcp bind local error")
        let kind = if cancelled { TransportFailureKind.Cancelled }
            else if configuration || Has(text, "response body limit exceeded") || Has(text, "response too large") ||
                Has(text, "replay miss") { TransportFailureKind.Configuration }
            else if timeout || errno == "ETIMEDOUT" || Has(text, "timeout") { TransportFailureKind.Timeout }
            else { TransportFailureKind.Connection }
        let token = "[$errno]"
        let safe = if kind == TransportFailureKind.Cancelled { InterfaceStrings.Format(StringKeys.S05_006) }
            else if errno != nil && message.IndexOf(token, StringComparison.OrdinalIgnoreCase) < 0 { "$message $token" }
            else { message }
        return TransportFailure(kind, safe, errno, stage)
    }

    private func SocketErrno(socket SocketError?) string? {
        return switch socket ?? SocketError.Success {
            case SocketError.TimedOut: "ETIMEDOUT"
            case SocketError.AddressAlreadyInUse: "EADDRINUSE"
            case SocketError.NoBufferSpaceAvailable: "ENOBUFS"
            case SocketError.ConnectionRefused: "ECONNREFUSED"
            case SocketError.HostNotFound: "ENOTFOUND"
            case SocketError.NoData: "ENOTFOUND"
            case SocketError.ConnectionReset: "ECONNRESET"
            default: nil
        }
    }

    private func MessageErrno(text string) string? {
        if Has(text, "etimedout") || Has(text, "timed out") || Has(text, "timeout") { return "ETIMEDOUT" }
        if Has(text, "eaddrinuse") || Has(text, "address already in use") { return "EADDRINUSE" }
        if Has(text, "enobufs") || Has(text, "no buffer space") { return "ENOBUFS" }
        if Has(text, "econnrefused") || Has(text, "connection refused") { return "ECONNREFUSED" }
        if Has(text, "enotfound") || Has(text, "name or service not known") { return "ENOTFOUND" }
        if Has(text, "econnreset") || Has(text, "connection reset") { return "ECONNRESET" }
        return nil
    }

    private func Has(text string, value string) bool -> text.IndexOf(value, StringComparison.Ordinal) >= 0
    }
}

public shared class WireRequestIds {
    private var last int64

    public func Next() int64 {
        let id = Interlocked.Increment(ref last)
        return if id == 0 { Interlocked.Increment(ref last) } else { id }
    }
}
