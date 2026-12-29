package Galaxy.Runtime.Core

import Galaxy.Base.Network
import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers

internal data class RunOutcome(Kind string = "ok", TerminalReason string? = nil, ErrorCode string? = nil,
                               RetryAfterSeconds float64? = nil, LifecycleFailed bool? = nil) {
    shared {
        internal const RateLimitedCode string = "rate_limited"
    }
}

internal data class TerminalErrorInput(Message string, Status int32? = nil, RequestId string? = nil,
                                      ProviderCode string? = nil, Fields ProviderErrorFields? = nil,
                                      RetryAfterSeconds float64? = nil, ContextLimit bool = false,
                                      BadRequest bool = false, OutOfCredits bool = false, Offline bool = false,
                                      TlsVersionUnsupported bool = false, Cancelled bool = false, Url string? = nil,
                                      Replay bool = false, ReasoningExhausted bool = false)

internal data class TerminalErrorPlan(ErrorType string?, Message string, Outcome RunOutcome, Remediation string? = nil) {
    internal func Event(input TerminalErrorInput, origin string?) SessionErrorEventBuilder? {
        if ErrorType == nil { return nil }
        return SessionErrorEventBuilder(SessionErrorType(ErrorType), Message)
            .WithErrorCode(Outcome.ErrorCode).WithStatusCode(input.Status)
            .WithProviderCallId(input.RequestId).WithProviderErrorCode(input.Fields?.Code)
            .WithProviderErrorType(input.Fields?.Type).WithProviderErrorParam(input.Fields?.Param)
            .WithRemediation(Remediation).WithUrl(input.Url).WithOriginatingMessageId(origin)
    }
}

internal shared class TerminalErrorPlanner {
    internal func FromAttempt(attempt AttemptOutcome, message string) TerminalErrorInput {
        if let api = attempt as AttemptOutcome.ApiError {
            let failure = api.ProviderFailure
            let status = failure?.Status ?? api.Wire?.Status ?? ProjectionField.Int(api.Payload, "status") ?? api.ResponseStatus
            return TerminalErrorInput(api.Message, Status: status, RequestId: api.LastRequestId,
                ProviderCode: api.Wire?.Code ?? failure?.Code, Fields: failure?.Fields,
                RetryAfterSeconds: api.ProcessorRetryAfterSeconds ?? failure?.RetryAfterSeconds,
                ContextLimit: failure?.ContextLimit == true || api.ResultClass == "context_limit",
                BadRequest: status == 400 || api.ResultClass == "bad_request",
                OutOfCredits: (failure?.Class ?? api.ResultClass) == "out_of_credits", Url: failure?.Url)
        }
        return TerminalErrorInput(message, Cancelled: attempt is AttemptOutcome.UserAbort,
            Offline: attempt.ResultClass == "offline",
            TlsVersionUnsupported: (attempt as AttemptOutcome.NonRetryableError)?.Transport?.Kind ==
                TransportFailureKind.TlsVersionUnsupported,
            Replay: attempt.ResultClass == ModelReplayFailure.ResultClass,
            ReasoningExhausted: attempt.ResultClass == ResponseClassification.ExhaustedReasoning)
    }

    internal func Plan(input TerminalErrorInput) TerminalErrorPlan {
        let failed = RunOutcome(LifecycleFailed: true)
        return switch input {
            case _ when input.Cancelled: TerminalErrorPlan(nil, input.Message, RunOutcome(TerminalReason: "user_abort"))
            case _ when input.Replay: TerminalErrorPlan(SessionErrorType.Replay, input.Message, failed)
            case _ when input.TlsVersionUnsupported: TerminalErrorPlan(SessionErrorType.Query, input.Message,
                failed with { ErrorCode = TlsVersionUnsupportedException.ErrorCode })
            case _ when input.ProviderCode == "cyber_policy": TerminalErrorPlan(SessionErrorType.Query,
                "The provider refused this request under its cybersecurity policy. " + input.Message, failed,
                SessionRemediation.RewindConversation)
            case _ when input.Status is (401 or 403) && !input.ContextLimit:
                TerminalErrorPlan(SessionErrorType.Authentication, input.Message, failed)
            case _ when input.Status == 402 || input.OutOfCredits || input.ProviderCode == "subscription_sharing_usage_limit_exceeded":
                TerminalErrorPlan(SessionErrorType.Quota, input.Message, failed)
            case _ when input.ProviderCode == "subscription_sharing_user_not_eligible":
                TerminalErrorPlan(SessionErrorType.Authentication, input.Message, failed)
            case _ when input.ContextLimit: TerminalErrorPlan(SessionErrorType.ContextLimit, input.Message, failed)
            case _ when input.Status == 429: TerminalErrorPlan(SessionErrorType.RateLimit, input.Message,
                failed with { ErrorCode = RunOutcome.RateLimitedCode, RetryAfterSeconds = input.RetryAfterSeconds })
            case _ when input.Offline: TerminalErrorPlan(SessionErrorType.Offline, input.Message, failed)
            case _ when input.ReasoningExhausted: TerminalErrorPlan(SessionErrorType.Query,
                InterfaceStrings.Format(StringKeys.S05_004, []StringSlot{StringSlot("message value", input.Message)}), failed)
            default: TerminalErrorPlan(SessionErrorType.Query, InterfaceStrings.Format(StringKeys.S05_012,
                []StringSlot{StringSlot("error", input.Message)}), failed)
        }
    }
}
