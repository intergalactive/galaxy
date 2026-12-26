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

    public init(status int32?, headers IReadOnlyDictionary[string, []string]?, body string?, cause WireCause? = nil,
                midStream bool = false, transport TransportFailure? = nil, githubCopilot bool = false) {
        Status = if status == 0 { nil } else { status }
        Headers = headers
        Cause = cause
        RequestId = if headers == nil { nil } else { ResponseMetadata(headers, githubCopilot).RequestId }
        Category = if transport?.Kind == TransportFailureKind.Cancelled { "user_abort" }
            else if transport?.Kind == TransportFailureKind.Timeout { "connection_timeout" }
            else if midStream { "api_error" } else { Categorize(Status, headers != nil) }
        var detail = body
        if !string.IsNullOrWhiteSpace(body) && body.TrimStart().StartsWith("{", StringComparison.Ordinal) {
            try {
                using let json = JsonDocument.Parse(body)
                let root = json.RootElement
                if root.TryGetProperty("error", out let error) && error.ValueKind == JsonValueKind.Object {
                    Error = error.Clone()
                    Code = Field(error, "code")
                    Param = Field(error, "param")
                    Type = Field(error, "type")
                    detail = Field(error, "message") ?? Field(root, "message") ?? body
                } else { detail = Field(root, "message") ?? body }
            } catch (JsonException) { }
        }
        let prefix = Status?.ToString(CultureInfo.InvariantCulture)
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

    private func Field(json JsonElement, name string) string? ->
        if json.TryGetProperty(name, out let value) && value.ValueKind == JsonValueKind.String { value.GetString() } else { nil }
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
