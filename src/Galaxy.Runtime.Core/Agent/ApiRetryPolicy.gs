package Galaxy.Runtime.Core

import Galaxy.Base.Network
import Galaxy.Runtime.Core.Events
import System

internal data struct TurnRetryPlan(Delay TimeSpan, Reason string)

internal shared class ApiRetryPolicy {
    internal func Plan(config TurnLoopConfig, budget TurnRetryBudget, api AttemptOutcome.ApiError, clock TimeProvider) TurnRetryPlan? {
        // A status carried in an otherwise successful response stream informs classification, not HTTP retry scheduling.
        let status = api.ResponseStatus ?? api.Wire?.Status ?? ProjectionField.Int(api.Payload, "status")
        if status == 402 || (api.ProviderFailure?.NeverRetry == true &&
            (api.ResultClass != "bad_request" || api.RejectedInlineIndices == nil)) { return nil }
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
}
