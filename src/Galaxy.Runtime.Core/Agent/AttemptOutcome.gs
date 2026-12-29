package Galaxy.Runtime.Core

import Galaxy.Base.Network
import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.Text.Json

internal sealed class AttemptOutcome {
    internal let ResultClass string?

    private init(resultClass string?) { ResultClass = resultClass }

    internal func UploadRecovery() Func[UploadRetry?]? -> switch this {
        case api is ApiError: api.PlanUploadRecovery
        case transport is NonApiRetry: transport.PlanUploadRecovery
        default: nil
    }

    internal class ResponseEmitted(resultClass string?, terminalTool bool = false) : AttemptOutcome(resultClass) {
        internal let TerminalTool bool = terminalTool
    }
    internal class RequestBlocked(resultClass string?) : AttemptOutcome(resultClass) {}
    internal class ContinuationAdded(resultClass string?) : AttemptOutcome(resultClass) {}

    internal class ToolCallsReady(resultClass string?, callIds ImmutableArray[string], assistantMessageStart int32)
        : AttemptOutcome(resultClass) {
        internal let CallIds ImmutableArray[string] = callIds
        internal let AssistantMessageStart int32 = assistantMessageStart
    }

    internal class SteeringInterrupted(resultClass string?, replyText string?) : AttemptOutcome(resultClass) {
        internal let ReplyText string? = replyText
    }

    internal class UserAbort(resultClass string?, errorText string?, source TurnCancellationSource = TurnCancellationSource.None)
        : AttemptOutcome(resultClass) {
        internal let ErrorText string? = errorText
        internal let Source TurnCancellationSource = source
    }

    internal class ApiError(resultClass string?, payload JsonElement, processorRetryAfterSeconds float64?,
                            processorRetryReason string?, credentialRefreshed bool, requestChangedByProcessor bool,
                            binariesRemoved bool, lastRequestId string?, message string, wire WireError? = nil,
                            rejectedInlineIndices ([]int32)? = nil, providerFailure ProviderFailure? = nil,
                            responseStatus int32? = nil, recognizedUploadTimeout bool = false,
                            sizeRecovery SizeRecoveryDecision? = nil, uploadRecovery Func[UploadRetry?]? = nil,
                            rejectedThinkingBinding bool = false, promptReducedForContextLimit bool = false) : AttemptOutcome(resultClass) {
        internal let Payload JsonElement = payload
        internal let ProcessorRetryAfterSeconds float64? = processorRetryAfterSeconds
        internal let ProcessorRetryReason string? = processorRetryReason
        internal let CredentialRefreshed bool = credentialRefreshed
        internal let RequestChangedByProcessor bool = requestChangedByProcessor || promptReducedForContextLimit
        internal let BinariesRemoved bool = binariesRemoved
        internal let LastRequestId string? = lastRequestId
        internal let Message string = message
        internal let Wire WireError? = wire
        internal let RejectedInlineIndices ([]int32)? = rejectedInlineIndices
        internal let ProviderFailure ProviderFailure? = providerFailure
        internal let ResponseStatus int32? = responseStatus
        internal let SizeRecovery SizeRecoveryDecision? = sizeRecovery
        internal let PlanUploadRecovery Func[UploadRetry?]? = uploadRecovery
        internal let RejectedThinkingBinding bool = rejectedThinkingBinding
        internal let PromptReducedForContextLimit bool = promptReducedForContextLimit
        internal prop IsMessagesShapeRecovery bool -> RejectedInlineIndices != nil || RejectedThinkingBinding
        internal func ExemptsFinalRetryShrink(status int32?) bool ->
            status == 429 || recognizedUploadTimeout || BinariesRemoved || IsMessagesShapeRecovery
    }

    internal class NonApiRetry(resultClass string?, delaySeconds float64, reason string, lastErrorMessage string,
                               uploadRecovery Func[UploadRetry?]? = nil, doneUnfinalizable bool = false,
                               endedAtFrameBoundary bool = false)
        : AttemptOutcome(resultClass) {
        internal let DelaySeconds float64 = delaySeconds
        internal let Reason string = reason
        internal let LastErrorMessage string = lastErrorMessage
        internal let PlanUploadRecovery Func[UploadRetry?]? = uploadRecovery
        internal let DoneUnfinalizable bool = doneUnfinalizable
        internal prop AllowsRetryAfterOutput bool -> doneUnfinalizable || endedAtFrameBoundary
    }

    internal class NonRetryableError(resultClass string?, message string, transport TransportFailure? = nil)
        : AttemptOutcome(resultClass) {
        internal let Message string = message
        internal let Transport TransportFailure? = transport
    }
}

internal data struct TurnResultFlags(ResponseEmitted bool, UserHalted bool)

internal sealed class FailedRun {
    internal let LastAttempt AttemptOutcome

    private init(lastAttempt AttemptOutcome) { LastAttempt = lastAttempt }

    internal class AbortedRun(abort AttemptOutcome.UserAbort, totalWait TimeSpan = default(TimeSpan)) : FailedRun(abort) {
        internal let TotalWait TimeSpan = totalWait
    }
    internal class RawApiFailure(error AttemptOutcome.ApiError) : FailedRun(error) {}
    internal class InternalRunError(error AttemptOutcome.NonRetryableError) : FailedRun(error) {}

    internal class RetriesExhausted(lastAttempt AttemptOutcome, retryCount uint32, totalWait TimeSpan,
                                    lastApiError JsonElement?, lastRequestId string?, lastMessage string,
                                    messageOverride string?) : FailedRun(lastAttempt) {
        internal let RetryCount uint32 = retryCount
        internal let TotalWait TimeSpan = totalWait
        internal let LastApiError JsonElement? = lastApiError
        internal let LastRequestId string? = lastRequestId
        internal let LastMessage string = lastMessage
        internal let MessageOverride string? = messageOverride
    }
}

internal shared class AttemptResults {
    internal func TurnFlags(outcome AttemptOutcome) TurnResultFlags ->
        TurnResultFlags(outcome is AttemptOutcome.ResponseEmitted, outcome is AttemptOutcome.RequestBlocked)

    internal func Failure(outcome AttemptOutcome) FailedRun? -> switch outcome {
        case abort is AttemptOutcome.UserAbort: FailedRun.AbortedRun(abort)
        case error is AttemptOutcome.ApiError: FailedRun.RawApiFailure(error)
        case error is AttemptOutcome.NonRetryableError: FailedRun.InternalRunError(error)
        default: nil
    }

    internal func Exhaust(outcome AttemptOutcome, retryCount uint32, totalWait TimeSpan,
                          messageOverride string? = nil) FailedRun.RetriesExhausted ->
        switch outcome {
            case api is AttemptOutcome.ApiError:
                FailedRun.RetriesExhausted(api, retryCount, totalWait, api.Payload, api.LastRequestId, api.Message, messageOverride)
            case other is AttemptOutcome.NonApiRetry:
                FailedRun.RetriesExhausted(other, retryCount, totalWait, nil, nil, other.LastErrorMessage, messageOverride)
            default: throw ArgumentException("Only a retry outcome can exhaust the retry budget.", nameof(outcome))
        }

    internal func ExhaustionMessage(failure FailedRun.RetriesExhausted) string {
        let last = LastError(failure.LastMessage)
        let slots = List[StringSlot]{
            StringSlot("retries", failure.RetryCount.ToString(CultureInfo.InvariantCulture)),
            StringSlot("seconds", failure.TotalWait.TotalSeconds.ToString("F2", CultureInfo.InvariantCulture)),
            StringSlot("last error", last)
        }
        let hasId = !string.IsNullOrEmpty(failure.LastRequestId)
        if hasId { slots.Add(StringSlot("request id", failure.LastRequestId!!)) }
        let message = failure.MessageOverride ?? InterfaceStrings.Format(StringKeys.S05_003, if hasId { 1 } else { 0 }, slots.ToArray())
        let error = InterfaceStrings.Format(StringKeys.S05_004, []StringSlot{StringSlot("message value", message)})
        return if failure.LastApiError == nil { error } else {
            error + InterfaceStrings.Format(StringKeys.S05_004, 1, []StringSlot{StringSlot("last API error message", last)})
        }
    }

    internal func SlowStreamMessage(failure AttemptOutcome.NonApiRetry, attempts uint32, elapsed TimeSpan) string ->
        InterfaceStrings.Format(StringKeys.S05_005, if attempts == 1U { 0 } else { 1 }, []StringSlot{
            StringSlot("attempts", attempts.ToString(CultureInfo.InvariantCulture)),
            StringSlot("seconds", elapsed.TotalSeconds.ToString("F0", CultureInfo.InvariantCulture)),
            StringSlot("last error", LastError(failure.LastErrorMessage))
        })

    private func LastError(message string) string -> if string.IsNullOrWhiteSpace(message) { "Unknown error" } else { message }
}
