package Galaxy.Runtime.Core

import Galaxy.Base.Network
import Galaxy.Runtime.Core.Events
import System
import System.Globalization
import System.Text.Json

internal data struct TurnRetryPlan(Delay TimeSpan, Reason string)

internal shared class ApiRetryPolicy {
    private const MaxEmbeddedErrorChars int32 = 16 * 1024

    internal func Plan(config TurnLoopConfig, budget TurnRetryBudget, api AttemptOutcome.ApiError, clock TimeProvider) TurnRetryPlan? {
        let status = api.Wire?.Status ?? ProjectionField.Int(api.Payload, "status")
        let headers = if let raw = api.Wire?.Headers { ResponseMetadata(raw) } else { nil }
        let retryAfter = headers?.Get("retry-after")
        let retryAfterMs = headers?.Get("retry-after-ms")
        var explicitlyRetryable = false
        if let policy = headers?.Get("x-should-retry") {
            for value in policy.Split(',') {
                if string.Equals(value.Trim(), "false", StringComparison.OrdinalIgnoreCase) { return nil }
                if string.Equals(value.Trim(), "true", StringComparison.OrdinalIgnoreCase) { explicitlyRetryable = true }
            }
        }
        if NeverRetry(api, status, retryAfter != nil || retryAfterMs != nil) { return nil }
        let reason = api.ProcessorRetryReason ?? (if status == 429 { "rate_limit" }
                     else if status == 401 { "transient_auth_error" } else { "api_error" })
        let policy = config.RateLimitRetryPolicy
        if let seconds = api.ProcessorRetryAfterSeconds {
            return if seconds >= 0.0 && seconds <= policy.MaxRetryAfterSeconds {
                TurnRetryPlan(TimeSpan.FromSeconds(seconds), reason)
            } else { nil }
        }
        if api.CredentialRefreshed { return TurnRetryPlan(TimeSpan.Zero, reason) }
        if explicitlyRetryable || api.RejectedInlineIndices != nil || status == nil ||
            status is (408 or 409 or 429 or 499) || status >= 500 || config.AllowsExtraStatus(status.Value) {
            let fallback = if status == 429 {
                policy.DefaultRetryAfterSeconds + policy.InitialRetryAfterBackoffExtraSeconds *
                    Math.Pow(policy.RetryAfterBackoffExtraGrowth, budget.Retries)
            } else { 0.5 * Math.Pow(2, budget.Retries) }
            let delay = RetryDelay.ApiBackoff(retryAfterMs, retryAfter, fallback, clock,
                TimeSpan.FromSeconds(policy.MaxRetryAfterSeconds), Random.Shared.NextDouble())
            return if delay != nil { TurnRetryPlan(delay.Value, reason) } else { nil }
        }
        return if status == 401 && budget.Retries < Math.Min(config.MaxRetries, 2U) &&
            policy.MaxRetryAfterSeconds >= 1.0 { TurnRetryPlan(TimeSpan.FromSeconds(1), reason) } else { nil }
    }

    private func NeverRetry(api AttemptOutcome.ApiError, status int32?, hasRetryAfter bool) bool {
        if status == 402 { return true }
        let error = api.Wire?.Error
        return HasVeto(error ?? api.Payload, status, hasRetryAfter, if error == nil { 0 } else { 1 }, readEmbedded: true) ||
            EmbeddedVeto(api.Message, status, hasRetryAfter)
    }

    private func HasVeto(envelope JsonElement, status int32?, hasRetryAfter bool, firstDepth int32, readEmbedded bool) bool {
        var details = envelope
        var depth = firstDepth
        while depth <= 4 && details.ValueKind == JsonValueKind.Object {
            if IsProviderVeto(details, status, hasRetryAfter) { return true }
            if readEmbedded && EmbeddedVeto(ProjectionField.Text(details, "message"), status, hasRetryAfter) { return true }
            details = ProjectionField.Member(details, "error")
            depth++
        }
        return false
    }

    private func EmbeddedVeto(message string?, status int32?, hasRetryAfter bool) bool {
        if message == nil || message.Length < 5 || message.Length > MaxEmbeddedErrorChars || !char.IsWhiteSpace(message[3]) ||
            !int32.TryParse(message.AsSpan(0, 3), NumberStyles.None, CultureInfo.InvariantCulture, out let embeddedStatus) ||
            embeddedStatus < 100 || embeddedStatus > 599 { return false }
        var start = 4
        while start < message.Length && char.IsWhiteSpace(message[start]) { start++ }
        if start == message.Length || message[start] != '{' { return false }
        try {
            using let body = JsonDocument.Parse(message.AsMemory(start), JsonDocumentOptions{MaxDepth: 16})
            let effectiveStatus = status ?? embeddedStatus
            return effectiveStatus == 402 || HasVeto(body.RootElement, effectiveStatus, hasRetryAfter, 0, readEmbedded: false)
        } catch (JsonException) {
            return false
        }
    }

    private func IsProviderVeto(details JsonElement, status int32?, hasRetryAfter bool) bool {
        let code = ProjectionField.Text(details, "code")
        if code is ("subscription_sharing_usage_limit_exceeded" or "subscription_sharing_user_not_eligible") {
            return true
        }
        if status == nil { return code is ("cyber_policy" or "content_policy_violation" or "invalid_prompt" or "content_filter") }
        if status == 429 {
            return code is ("credit_balance_exhausted" or "organization_spend_limit_exceeded" or "project_spend_limit_exceeded" or
                "organization_usage_limit_exceeded" or "insufficient_quota" or "billing_hard_limit_reached") ||
                ProjectionField.Text(details, "type") == "insufficient_quota" ||
                (!hasRetryAfter && ProjectionField.Text(ProjectionField.Member(details, "details"), "error_code") == "enforced_spend_limit_reached")
        }
        if status != 400 { return false }
        let message = ProjectionField.Text(details, "message") ?? ""
        return message.Contains("credit balance is too low", StringComparison.OrdinalIgnoreCase) ||
            message.StartsWith("You have reached your specified", StringComparison.OrdinalIgnoreCase)
    }
}
