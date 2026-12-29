package Galaxy.Runtime.Core

import Galaxy.Base.Network
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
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
        if IsPermanent(status, code, api.ProviderFailure) { return nil }
        let headers = if let raw = api.Wire?.Headers { ResponseMetadata(raw) } else { nil }
        let retryAfter = headers?.Get("retry-after")
        let retryAfterMs = headers?.Get("retry-after-ms")
        let directive = RetryDirective(headers)
        if directive == false { return nil }
        let policy = config.RateLimitRetryPolicy
        if api.ProviderFailure?.ContextLimit == true || api.ResultClass == "context_limit" {
            return if api.PromptReducedForContextLimit && policy.MaxRetryAfterSeconds >= 1.0 &&
                WithinDelayCap(config, headers, clock) {
                TurnRetryPlan(TimeSpan.FromSeconds(1), api.ProcessorRetryReason ?? "context_overflow")
            } else { nil }
        }
        let reason = api.ProcessorRetryReason ?? (if status == 429 { "rate_limit" }
                     else if status == 401 { "transient_auth_error" } else { "api_error" })
        if let seconds = api.ProcessorRetryAfterSeconds {
            return if seconds >= 0.0 && seconds <= policy.MaxRetryAfterSeconds {
                TurnRetryPlan(TimeSpan.FromSeconds(seconds), reason)
            } else { nil }
        }
        if status == 401 && api.CredentialRefreshed {
            return if WithinDelayCap(config, headers, clock) { TurnRetryPlan(TimeSpan.Zero, reason) } else { nil }
        }
        if directive == true || api.IsMessagesShapeRecovery || status == nil ||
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
        if status == 401 && budget.Retries < Math.Min(config.MaxRetries, 2U) &&
            policy.MaxRetryAfterSeconds >= 1.0 && WithinDelayCap(config, headers, clock) {
            return TurnRetryPlan(TimeSpan.FromSeconds(1), reason)
        }
        return nil
    }

    internal func AllowsCredentialRefresh(config TurnLoopConfig, failure ProviderFailure,
                                          headers ResponseMetadata, clock TimeProvider) bool ->
        !failure.ContextLimit && !IsPermanent(401, failure.Code, failure) &&
            RetryDirective(headers) != false && WithinDelayCap(config, headers, clock)

    private func IsPermanent(status int32?, code string?, failure ProviderFailure?) bool ->
        status == 402 || code is ("subscription_sharing_usage_limit_exceeded" or "subscription_sharing_user_not_eligible") ||
        code is ("cyber_policy" or "content_policy_violation" or "invalid_prompt" or "content_filter") ||
        (failure?.NeverRetry == true && failure.Class != "bad_request")

    private func RetryDirective(headers ResponseMetadata?) bool? {
        var retry bool? = nil
        if let hint = headers?.Get("x-should-retry") {
            for value in hint.Split(',') {
                if string.Equals(value.Trim(), "false", StringComparison.OrdinalIgnoreCase) { return false }
                if string.Equals(value.Trim(), "true", StringComparison.OrdinalIgnoreCase) { retry = true }
            }
        }
        return retry
    }

    private func WithinDelayCap(config TurnLoopConfig, headers ResponseMetadata?, clock TimeProvider) bool {
        let milliseconds = headers?.Get("retry-after-ms")
        let retryAfter = headers?.Get("retry-after")
        return !RetryDelay.TryReadRetryAfter(milliseconds, retryAfter, clock, out _) ||
            RetryDelay.ApiBackoff(milliseconds, retryAfter, 1.0, clock,
                TimeSpan.FromSeconds(config.RateLimitRetryPolicy.MaxRetryAfterSeconds), 0.0) != nil
    }
}
