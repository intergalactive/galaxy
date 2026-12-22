package Galaxy.Runtime.Core

internal enum ContinuationSource { TokenExhaustion, ReasoningExhaustion }

internal data class PendingContinuation(Origin ContinuationSource, Attempt uint32)
internal data class PendingStreamRecovery(Reason string, InterruptedAttempt uint32)

internal data class ContinuationState(
    ConsecutiveTokenExhaustions uint32 = 0U,
    ConsecutiveReasoningOnlyTurns uint32 = 0U,
    PendingContinuation PendingContinuation? = nil,
    ConsecutiveEmptyResponses uint32 = 0U,
    RetryBudgetRemaining bool = true,
    InterruptedReplyPrefix string? = nil,
    PendingStreamRecovery PendingStreamRecovery? = nil) {
    internal func ForNextTurn(retryBudgetRemaining bool) ContinuationState ->
        this with { RetryBudgetRemaining = retryBudgetRemaining }
}
