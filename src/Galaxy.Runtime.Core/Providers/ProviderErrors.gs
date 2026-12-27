package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Network
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import System
import System.Globalization
import System.Text.RegularExpressions

internal data class ProviderFailure(Class string, Message string, Status int32? = nil, Code string? = nil,
                                    DiagnosticCode string = "other", Url string? = nil,
                                    RetryAfterSeconds float64? = nil, NeverRetry bool = false)

internal shared class ProviderErrors {
    private let urlPattern Regex = Regex("https?://[^\\s<>\"']+", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant |
        RegexOptions.NonBacktracking)

    internal func Classify(error WireError, provider ProviderKind, baseUrl string, wireModel string?,
                           clock TimeProvider, sanitize Func[string, string]? = nil) ProviderFailure {
        let status = error.Status
        let headers = if let raw = error.Headers { ResponseMetadata(raw) } else { nil }
        let retryAfter = headers?.Get("retry-after")
        let hasRetryHint = retryAfter != nil || headers?.Get("retry-after-ms") != nil
        let signal = Signal(error, provider)
        let diagnostic = signal ?? "other"
        let code = signal ?? error.Code ?? error.Type
        let anthropicCreditMessage = provider == ProviderKind.Anthropic && status == 400 &&
            (HasAnthropicCreditMessage(error.RawStructuredMessage) || HasAnthropicCreditMessage(error.StructuredMessage) ||
                HasAnthropicCreditMessage(error.RawTopLevelMessage) ||
                HasAnthropicCreditMessage(error.EmbeddedMessage) || HasAnthropicCreditMessage(error.UnstructuredBody))
        let publish = sanitize ?? ((text string) -> ProviderErrorSanitizer().Redact(text, RedactionFilter(TimeProvider.System)))
        if status == 402 || anthropicCreditMessage || (status == 429 &&
            (IsOpenAiCredit(signal) || (signal == "enforced_spend_limit_reached" && !hasRetryHint))) {
            let message = Display(error, publish, credits: true)
            let url = urlPattern.Match(message)
            return ProviderFailure("out_of_credits", message, status, code, diagnostic,
                if url.Success { url.Value.TrimEnd('.', ',', ';', ':', '!', '?', ')', ']', '}') } else { nil }, NeverRetry: true)
        }
        if status is (401 or 403) {
            let message = InterfaceStrings.Format(StringKeys.SX_014, []StringSlot{StringSlot("baseUrl", DisplayUrl(Uri(baseUrl))),
                StringSlot("status", status.Value.ToString(CultureInfo.InvariantCulture))})
            return ProviderFailure("authentication", message, status, code, diagnostic)
        }
        let message = if status == 404 {
            let url = DisplayUrl(Uri(baseUrl))
            if string.IsNullOrWhiteSpace(wireModel) { At(5, url) }
            else { InterfaceStrings.Format(StringKeys.S06_088, 4, []StringSlot{StringSlot("model", wireModel), StringSlot("url", url)}) }
        } else { PassThrough(Display(error, publish)) }
        if IsContentPolicy(signal) {
            return ProviderFailure("content_policy", message, status, code, diagnostic, NeverRetry: true)
        }

        if status == 429 || (status == 529 && signal == "overloaded_error") ||
            (status == 503 && signal == "server_is_overloaded") {
            let seconds = RetryDelay.ReadRetryAfterSeconds(retryAfter, clock)
            return ProviderFailure("rate_limit", message, status, code, diagnostic, RetryAfterSeconds: seconds)
        }
        if status == 404 {
            return ProviderFailure(if string.IsNullOrWhiteSpace(wireModel) { "not_found" } else { "model_not_found" },
                message, status, code, diagnostic)
        }
        return ProviderFailure(if status == 400 { "bad_request" } else { error.Category },
            message, status, code, diagnostic, NeverRetry: status == 400)
    }

    internal func Display(error WireError, sanitize Func[string, string], credits bool = false) string {
        let detail = error.StructuredMessage ?? error.TopLevelMessage
        if detail == nil { return if credits { InterfaceStrings.Format(StringKeys.SX_020) } else { error.Display(nil) } }
        let candidate = sanitize(detail)
        if string.IsNullOrWhiteSpace(candidate) || candidate.AsSpan().IndexOfAny("?#\"{}\\`=&".AsSpan()) >= 0 {
            return error.Display(nil)
        }
        return if credits { candidate } else { error.Display(candidate) }
    }

    internal func Offline(target string, model string) ProviderFailure ->
        ProviderFailure("offline", InterfaceStrings.Format(StringKeys.S01_073,
            []StringSlot{StringSlot("host", target), StringSlot("model", model)}), NeverRetry: true)

    internal func RewriteTransport(error TransportFailure, baseUrl string) string {
        if error.Errno == "ECONNREFUSED" {
            let uri = Uri(baseUrl)
            return At(if uri.Port == 11434 { 0 } else if NetworkAdmission.IsLoopback(uri.IdnHost) { 1 } else { 2 }, DisplayUrl(uri))
        }
        return if error.Kind == TransportFailureKind.Timeout { At(3, DisplayUrl(Uri(baseUrl))) } else { PassThrough(error.Message) }
    }

    private func DisplayUrl(uri Uri) string ->
        uri.GetComponents(UriComponents.SchemeAndServer | UriComponents.Path, UriFormat.UriEscaped).TrimEnd('/')

    private func At(variant int32, url string) string ->
        InterfaceStrings.Format(StringKeys.S06_088, variant, []StringSlot{StringSlot("url", url)})

    private func PassThrough(message string) string ->
        InterfaceStrings.Format(StringKeys.S06_088, 6, []StringSlot{StringSlot("message value", message)})

    private func Signal(error WireError, provider ProviderKind) string? {
        let code = error.Code
        let kind = error.Type
        if provider == ProviderKind.Anthropic {
            if error.DetailsCode == "enforced_spend_limit_reached" { return error.DetailsCode }
            if code is ("billing_error" or "ramp_limit_exceeded" or "overloaded_error") { return code }
            if kind is ("billing_error" or "ramp_limit_exceeded" or "overloaded_error") { return kind }
        }
        if provider == ProviderKind.OpenAi {
            if IsOpenAiCredit(code) { return code }
            if kind == "insufficient_quota" { return kind }
            if code is ("slow_down" or "server_is_overloaded") { return code }
        }
        // These generic moderation codes are not the provider-specific quota or billing aliases.
        return if IsContentPolicy(code) { code } else if IsContentPolicy(kind) { kind } else { nil }
    }

    private func HasAnthropicCreditMessage(message string?) bool ->
        message != nil && (message.Contains("credit balance is too low", StringComparison.OrdinalIgnoreCase) ||
            message.StartsWith("You have reached your specified", StringComparison.OrdinalIgnoreCase))

    private func IsOpenAiCredit(code string?) bool ->
        code is ("credit_balance_exhausted" or "organization_spend_limit_exceeded" or "project_spend_limit_exceeded" or
            "organization_usage_limit_exceeded" or "insufficient_quota" or "billing_hard_limit_reached")

    private func IsContentPolicy(code string?) bool ->
        code is ("content_filter" or "content_policy_violation" or "cyber_policy" or "invalid_prompt")
}
