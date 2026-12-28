package Galaxy.Runtime.Core

import Galaxy.Base.Network
import Galaxy.Runtime.Core.Events
import System

internal data struct TurnRetryPlan(Delay TimeSpan, Reason string, ShrinkHistoricalBinaries bool = false)

internal shared class ApiRetryPolicy {
    internal func Plan(config TurnLoopConfig, budget TurnRetryBudget, api AttemptOutcome.ApiError, clock TimeProvider) TurnRetryPlan? {
        // A status carried in an otherwise successful response stream informs classification, not HTTP retry scheduling.
        let responseStatus = api.ResponseStatus ?? api.Wire?.Status ?? ProjectionField.Int(api.Payload, "status")
        let status = if responseStatus >= 100 && !(responseStatus >= 200 && responseStatus < 300) { responseStatus } else { nil }
        let error = ProjectionField.Member(api.Payload, "error")
        let code = api.ProviderFailure?.Code ?? api.Wire?.Code ?? api.Wire?.DetailsCode ?? api.Wire?.Type ??
            ProjectionField.Text(api.Payload, "code") ?? ProjectionField.Text(error, "code") ?? ProjectionField.Text(error, "type")
        if status == 402 || code is ("subscription_sharing_usage_limit_exceeded" or "subscription_sharing_user_not_eligible") ||
            (status == nil && code is ("cyber_policy" or "content_policy_violation" or "invalid_prompt" or "content_filter")) ||
            (api.ProviderFailure?.NeverRetry == true && api.ProviderFailure.Class != "bad_request") { return nil }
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
        let reason = api.ProcessorRetryReason ?? (if status == 429 { "rate_limit" }
                     else if status == 401 { "transient_auth_error" } else { "api_error" })
        let policy = config.RateLimitRetryPolicy
        if let seconds = api.ProcessorRetryAfterSeconds {
            return if seconds >= 0.0 && seconds <= policy.MaxRetryAfterSeconds {
                TurnRetryPlan(TimeSpan.FromSeconds(seconds), reason)
            } else { nil }
        }
        if status == 401 {
            let hinted = RetryDelay.TryReadRetryAfter(retryAfterMs, retryAfter, clock, out _)
            let delay = if hinted { RetryDelay.ApiBackoff(retryAfterMs, retryAfter, 1.0, clock,
                TimeSpan.FromSeconds(policy.MaxRetryAfterSeconds), Random.Shared.NextDouble()) } else { nil }
            if hinted && delay == nil { return nil }
            if api.CredentialRefreshed { return TurnRetryPlan(TimeSpan.Zero, reason) }
            if budget.Retries >= Math.Min(config.MaxRetries, 2U) { return nil }
            if delay != nil { return TurnRetryPlan(delay.Value, reason) }
            return if policy.MaxRetryAfterSeconds >= 1.0 { TurnRetryPlan(TimeSpan.FromSeconds(1), reason) } else { nil }
        }
        if explicitlyRetryable || api.RejectedInlineIndices != nil || status == nil ||
            status is (408 or 409 or 429 or 499) || status >= 500 || config.AllowsExtraStatus(status.Value) {
            let fallback = if status == 429 {
                policy.DefaultRetryAfterSeconds + policy.InitialRetryAfterBackoffExtraSeconds *
                    Math.Pow(policy.RetryAfterBackoffExtraGrowth, budget.Retries)
            } else { 0.5 * Math.Pow(2, budget.Retries) }
            let delay = RetryDelay.ApiBackoff(retryAfterMs, retryAfter, fallback, clock,
                TimeSpan.FromSeconds(policy.MaxRetryAfterSeconds), Random.Shared.NextDouble())
            return if delay != nil {
                TurnRetryPlan(delay.Value, reason, config.MaxRetries > 0U && budget.Retries == config.MaxRetries - 1U &&
                    !api.ExemptsFinalRetryShrink(status))
            } else { nil }
        }
        return nil
    }

    internal func AllowsCredentialRefresh(config TurnLoopConfig, headers ResponseMetadata, clock TimeProvider) bool {
        if let hint = headers.Get("x-should-retry") {
            for value in hint.Split(',') {
                if string.Equals(value.Trim(), "false", StringComparison.OrdinalIgnoreCase) { return false }
            }
        }
        let milliseconds = headers.Get("retry-after-ms")
        let retryAfter = headers.Get("retry-after")
        return !RetryDelay.TryReadRetryAfter(milliseconds, retryAfter, clock, out _) ||
            RetryDelay.ApiBackoff(milliseconds, retryAfter, 1.0, clock,
                TimeSpan.FromSeconds(config.RateLimitRetryPolicy.MaxRetryAfterSeconds), 0.0) != nil
    }
}
