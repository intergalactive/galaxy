package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Agent
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System.Collections.Immutable

internal data class ClassifiedResponse(Result ModelAttemptResult, Persist bool = true, Nudge EventEmission? = nil)

internal shared class ResponseClassification {
    internal const EmptyResponse string = "empty_response"
    internal const EmptyDelaySeconds float64 = 1.0
    internal const ExhaustedReasoning string = "reasoning_exhausted"

    internal func Classify(result ModelAttemptResult, context TurnAttemptContext, retryAllowed bool,
                           repetitionDetected bool) ClassifiedResponse {
        let response = result.Response!!
        let choice = response.Completion.Choices[0]
        let message = choice.Message
        let incoming = result.Continuation
        let reset = incoming with { ConsecutiveTokenExhaustions = 0U, ConsecutiveReasoningOnlyTurns = 0U,
            ConsecutiveEmptyResponses = 0U, PendingContinuation = nil }
        let interaction = context.Origin?.InteractionId
        let resultClass = result.Outcome.ResultClass

        if message.ToolCalls?.Count > 0 && choice.FinishReason != "content_filter" {
            let ids = ImmutableArray.CreateBuilder[string]()
            for call in response.RunnableTools { ids.Add(call.Id) }
            let outcome = AttemptOutcome.ToolCallsReady(resultClass, ids.ToImmutable(), context.Conversation?.MessageCount ?? 0)
            return ClassifiedResponse(result with { Outcome = outcome, Continuation = reset })
        }

        let visible = CompletionPostProcessing.HasVisibleOutput(message)
        let reasoningOnly = !visible && response.HasReasoning && !response.HasServerOutput
        if choice.FinishReason == "content_filter" || !string.IsNullOrEmpty(message.Refusal) {
            return Terminal(result, reset)
        }
        if choice.FinishReason == "length" {
            if repetitionDetected {
                return Terminal(result, reset with { ConsecutiveTokenExhaustions = incoming.ConsecutiveTokenExhaustions })
            }
            let count = incoming.ConsecutiveTokenExhaustions + 1U
            let state = reset with { ConsecutiveTokenExhaustions = count }
            let replace = reasoningOnly && context.FlagSnapshot?.IsEnabled("REASONING_EXHAUSTION_RECOVERY") == true
            if count <= context.Config.MaxLengthContinuations {
                let nudge = if replace { ContinuationNudge.ReplaceExhaustedReasoning(interaction) }
                    else { ContinuationNudge.ThinkingExhausted(interaction) }
                return Continue(result, state, ContinuationSource.TokenExhaustion, count, nudge)
            }
            if replace {
                let failure = AttemptOutcome.NonRetryableError(ExhaustedReasoning, InterfaceStrings.Format(StringKeys.S05_002))
                return ClassifiedResponse(result with { Outcome = failure, Continuation = state, Response = nil }, Persist: false)
            }
            return Terminal(result, state)
        }
        if reasoningOnly {
            let count = incoming.ConsecutiveReasoningOnlyTurns + 1U
            let state = reset with { ConsecutiveReasoningOnlyTurns = count }
            if count <= context.Config.MaxReasoningOnlyContinuations {
                return Continue(result, state, ContinuationSource.ReasoningExhaustion, count, ContinuationNudge.ReasoningOnly(interaction))
            }
            return Terminal(result, state)
        }
        if !visible && !response.HasReasoning && !response.HasServerOutput {
            let count = incoming.ConsecutiveEmptyResponses
            if retryAllowed && incoming.RetryBudgetRemaining && count < context.Config.MaxEmptyResponseRetries &&
                context.FlagSnapshot?.IsEnabled("STREAM_INTERRUPTION_RECOVERY") == true {
                let retry = AttemptOutcome.NonApiRetry(resultClass, EmptyDelaySeconds, EmptyResponse, "The model returned no content.")
                return ClassifiedResponse(result with { Outcome = retry, Response = nil,
                    Continuation = reset with { ConsecutiveEmptyResponses = count + 1U } }, Persist: false)
            }
            return Terminal(result, reset with { ConsecutiveEmptyResponses = count })
        }
        return Terminal(result, reset)
    }

    private func Continue(result ModelAttemptResult, state ContinuationState, origin ContinuationSource, count uint32,
                          nudge EventEmission) ClassifiedResponse ->
        ClassifiedResponse(result with { Outcome = AttemptOutcome.ContinuationAdded(result.Outcome.ResultClass),
            Continuation = state with { PendingContinuation = PendingContinuation(origin, count) } }, Nudge: nudge)

    private func Terminal(result ModelAttemptResult, state ContinuationState) ClassifiedResponse {
        let outcome = AttemptOutcome.ResponseEmitted(result.Outcome.ResultClass)
        let prefix = state.InterruptedReplyPrefix
        if string.IsNullOrEmpty(prefix) { return ClassifiedResponse(result with { Outcome = outcome, Continuation = state }) }
        let response = result.Response!!
        let choice = response.Completion.Choices[0]
        let message = choice.Message
        let text = prefix + CompletionPostProcessing.VisibleText(message.Content)
        let completion = response.Completion with { Choices = []CompletionChoice{
            choice with { Message = message with { Content = TextContent(text) } }
        } }
        let events = ImmutableArray.CreateBuilder[EventEmission](response.AssistantEvents.Count)
        events.AddRange(response.AssistantEvents)
        if events.Count > 0 {
            let first = events[0]
            let content = prefix + (EventEmissionFields.Text(first.Data, "content") ?? "")
            events[0] = first with { Data = ContractWire.ReplacePropertyRaw(first.Data, "content",
                EventEmissionFields.StringValue(content)) }
        }
        return ClassifiedResponse(result with { Outcome = outcome, Continuation = state with { InterruptedReplyPrefix = nil },
            Response = response with { Completion = completion, AssistantEvents = events.ToImmutable() } })
    }
}
