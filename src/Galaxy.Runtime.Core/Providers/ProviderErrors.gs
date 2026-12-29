package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Network
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import System
import System.Globalization
import System.Text.RegularExpressions

internal data class ProviderErrorFields(Code string?, Type string?, Param string?)

internal data class ProviderFailure(Class string, Message string, Status int32? = nil, Code string? = nil,
                                    DiagnosticCode string = "other", Url string? = nil,
                                    RetryAfterSeconds float64? = nil, NeverRetry bool = false,
                                    Fields ProviderErrorFields? = nil, ContextLimit bool = false)

internal shared class ProviderErrors {
    private let urlPattern Regex = Regex("https?://[^\\s<>\"']+", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant |
        RegexOptions.NonBacktracking)
    private let identifier Regex = Regex("\\A[A-Za-z0-9_.-]+\\z", RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    private let parameterPath Regex = Regex("\\A[A-Za-z_][A-Za-z0-9_-]*(?:\\[[0-9]+\\])*(?:\\.[A-Za-z_][A-Za-z0-9_-]*(?:\\[[0-9]+\\])*)*\\z",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)

    internal func Classify(error WireError, provider ProviderKind, baseUrl string, wireModel string?,
                           clock TimeProvider, sanitize Func[string, string]? = nil) ProviderFailure {
        let publish = sanitize ?? ((text string) -> ProviderErrorSanitizer().Redact(text, RedactionFilter(TimeProvider.System)))
        let headers = if let raw = error.Headers { ResponseMetadata(raw) } else { nil }
        let retryAfter = headers?.Get("retry-after")
        let hasRetryHint = retryAfter != nil || headers?.Get("retry-after-ms") != nil
        let allowedSignal = AllowListedSignal(error, provider)
        let contextLimit = IsContextLimit(error)
        let failure = ClassifySignal(error, provider, allowedSignal, baseUrl, wireModel, hasRetryHint, contextLimit, publish)
        return failure with {
            DiagnosticCode = allowedSignal ?? "other",
            Fields = ProviderErrorFields(PublishField(error.Code ?? error.DetailsCode, identifier, publish),
                PublishField(error.Type, identifier, publish), PublishField(error.Param, parameterPath, publish)),
            RetryAfterSeconds = RetryDelay.ReadRetryAfterSeconds(retryAfter, clock),
            ContextLimit = contextLimit
        }
    }

    private func ClassifySignal(error WireError, provider ProviderKind, allowedSignal string?, baseUrl string, wireModel string?,
                                hasRetryHint bool, contextLimit bool, publish Func[string, string]) ProviderFailure {
        let status = error.Status
        let signal = if error.Code is ("subscription_sharing_usage_limit_exceeded" or "subscription_sharing_user_not_eligible") {
            error.Code
        } else { allowedSignal }
        let code = signal ?? error.Code ?? error.Type
        let anthropicCreditMessage = provider == ProviderKind.Anthropic && status == 400 &&
            (HasAnthropicCreditMessage(error.RawStructuredMessage) || HasAnthropicCreditMessage(error.StructuredMessage) ||
                HasAnthropicCreditMessage(error.RawTopLevelMessage) ||
                HasAnthropicCreditMessage(error.EmbeddedMessage) || HasAnthropicCreditMessage(error.UnstructuredBody))
        if signal == "subscription_sharing_usage_limit_exceeded" {
            return ProviderFailure("out_of_credits", InterfaceStrings.Format(StringKeys.S06_021), status, code,
                NeverRetry: true)
        }
        if signal == "subscription_sharing_user_not_eligible" {
            return ProviderFailure("authentication", InterfaceStrings.Format(StringKeys.S06_022), status, code,
                NeverRetry: true)
        }
        if signal == "cyber_policy" {
            return ProviderFailure("content_policy", PassThrough(Display(error, publish)), status, code,
                NeverRetry: true)
        }
        if status == 402 || anthropicCreditMessage || (status == 429 &&
            (IsOpenAiCredit(signal) || (signal == "enforced_spend_limit_reached" && !hasRetryHint))) {
            let message = Display(error, publish, credits: true)
            let url = urlPattern.Match(message)
            return ProviderFailure("out_of_credits", message, status, code,
                Url: if url.Success { url.Value.TrimEnd('.', ',', ';', ':', '!', '?', ')', ']', '}') } else { nil }, NeverRetry: true)
        }
        if status is (401 or 403) && !contextLimit {
            let message = InterfaceStrings.Format(StringKeys.SX_014, []StringSlot{StringSlot("baseUrl", DisplayUrl(Uri(baseUrl))),
                StringSlot("status", status.Value.ToString(CultureInfo.InvariantCulture))})
            return ProviderFailure("authentication", message, status, code)
        }
        let message = if status == 404 && !contextLimit {
            let url = DisplayUrl(Uri(baseUrl))
            if string.IsNullOrWhiteSpace(wireModel) { At(5, url) }
            else { InterfaceStrings.Format(StringKeys.S06_088, 4, []StringSlot{StringSlot("model", wireModel), StringSlot("url", url)}) }
        } else { PassThrough(Display(error, publish)) }
        if IsContentPolicy(signal) {
            return ProviderFailure("content_policy", message, status, code, NeverRetry: true)
        }

        if contextLimit { return ProviderFailure("context_limit", message, status, code) }
        if status == 429 || (status == 529 && signal == "overloaded_error") ||
            (status == 503 && signal == "server_is_overloaded") {
            return ProviderFailure("rate_limit", message, status, code)
        }
        if status == 404 {
            return ProviderFailure(if string.IsNullOrWhiteSpace(wireModel) { "not_found" } else { "model_not_found" },
                message, status, code)
        }
        return ProviderFailure(if status == 400 { "bad_request" } else { error.Category },
            message, status, code, NeverRetry: status == 400)
    }

    internal func Display(error WireError, sanitize Func[string, string], credits bool = false) string {
        let detail = error.StructuredMessage ?? error.TopLevelMessage
        if detail == nil { return if credits { InterfaceStrings.Format(StringKeys.SX_020) } else { error.Display(nil) } }
        if detail.AsSpan().IndexOfAny("?#\"{}\\`=&%".AsSpan()) >= 0 {
            return error.Display(nil)
        }
        let candidate = sanitize(detail)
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

    private func AllowListedSignal(error WireError, provider ProviderKind) string? {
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

    private func PublishField(value string?, pattern Regex, publish Func[string, string]) string? ->
        if value != nil && value.Length <= 128 && pattern.IsMatch(value) { publish(value) } else { nil }

    private func IsContextLimit(error WireError) bool {
        if error.Code == "context_length_exceeded" || error.Type == "context_length_exceeded" { return true }
        for message in error.RawEnvelopeMessages {
            if IsContextLimitText(message) { return true }
        }
        return false
    }

    private func IsContextLimitText(message string) bool ->
        message.Contains("input length and `max_tokens` exceed context limit", StringComparison.OrdinalIgnoreCase) ||
            message.Contains("input length exceeds context limit", StringComparison.OrdinalIgnoreCase) ||
            message.Contains("prompt is too long", StringComparison.OrdinalIgnoreCase) ||
            message.Contains("your input exceeds the context window of this model", StringComparison.OrdinalIgnoreCase)
}
