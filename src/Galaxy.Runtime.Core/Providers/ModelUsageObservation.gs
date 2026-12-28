package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Redaction
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import System
import System.Diagnostics
import System.Text.Json
import System.Threading.Tasks

internal sealed class ModelUsageObservation(turn ProviderTurn, attempt ProviderAttempt, context TurnAttemptContext,
                                           onChunk Func[StreamingChunk, ValueTask]) {
    private let started int64 = Stopwatch.GetTimestamp()
    private var firstToken int64?
    private var firstOutputToken int64?
    private var lastToken int64
    private var tokenEvents int64
    private var response ProviderHttpResponse?
    private var providerCallId string?
    internal var Anthropic AnthropicStreamReducer?

    internal func ObserveResponse(value ProviderHttpResponse) {
        response = value
        if let dispatch = context.DispatchState { dispatch.ResponseOrigin = value.ResponseOrigin }
        if let requestId = value.Metadata.RequestId {
            providerCallId = turn.Redaction?.RedactLogText(requestId) ?? requestId
        }
    }

    internal func ForwardChunk(chunk StreamingChunk) ValueTask {
        if chunk.CarriesOutput {
            if let dispatch = context.DispatchState { dispatch.OutputObserved = true }
        }
        if chunk.TokenEvent {
            let timestamp = Stopwatch.GetTimestamp()
            firstToken = firstToken ?? timestamp
            lastToken = timestamp
            tokenEvents++
            if chunk.CarriesOutput && chunk.Output == StreamOutput.Answer {
                firstOutputToken = firstOutputToken ?? timestamp
            }
        }
        return onChunk(chunk)
    }

    internal func Build(result ModelAttemptResult?) EventEmission? {
        if response?.BodyStarted != true { return nil }
        let metadata = attempt.Metadata
        let reported = result?.Usage ?? Anthropic?.ReportedUsage()
        let phase = context.Phase
        let outcome = result?.Outcome
        let partial = outcome == nil || outcome is AttemptOutcome.ApiError || outcome is AttemptOutcome.NonApiRetry ||
            outcome is AttemptOutcome.NonRetryableError || outcome is AttemptOutcome.UserAbort ||
            outcome is AttemptOutcome.SteeringInterrupted
        let builder = AssistantUsageEventBuilder(turn.Model.SelectionId)
            .WithProvider(turn.ProviderName)
            .WithModelDisplayName(turn.ModelDisplayName)
            .WithProviderOrigin(turn.Origin.Value)
            .WithModelProvider(turn.ModelProvider)
            .WithProviderType(turn.ProviderType)
            .WithMaxPromptTokens(turn.MaxPromptTokens)
            .WithMaxOutputTokens(OutputLimit())
            .WithInputTokens(InputTokens(reported))
            .WithOutputTokens(reported?.OutputTokens)
            .WithCacheReadTokens(reported?.CacheReadTokens)
            .WithCacheWriteTokens(reported?.CacheWriteTokens)
            .WithReasoningTokens(reported?.ReasoningTokens)
            .WithDuration(Stopwatch.GetElapsedTime(started).TotalMilliseconds)
            .WithTimeToFirstTokenMs(Elapsed(firstToken))
            .WithOutputTtftMs(Elapsed(firstOutputToken))
            .WithInterTokenLatencyMs(InterTokenLatency())
            .WithInitiator(if phase == "subagent" { "sub-agent" } else if phase == "advisor" { "advisor" } else { nil })
            .WithPartial(if partial { true } else { nil })
            .WithResponseOrigin(response?.ResponseOrigin)
            .WithPhase(phase)
            .WithReasoningEffort(metadata.ReasoningEffort)
            .WithEffort(metadata.Effort)
            .WithInteractionType(metadata.InteractionType)
            .WithSeedSent(if metadata.SeedSent { true } else { nil })
            .WithApiCallId(metadata.CallId)
            .WithProviderCallId(providerCallId)
            .WithApiEndpoint(metadata.ApiEndpoint)
            .WithFinishReason(FinishReason(result))
            .WithContentFilterTriggered(if result?.Response?.Completion.Choices[0].FinishReason == "content_filter" { true } else { nil })
        if turn.Origin.Class == ProviderOriginClass.Local && reported?.Timings is ProviderTimings timings &&
            (timings.PrefillMs != nil || timings.DecodeMs != nil) {
            let _ = builder.WithTimings(AssistantUsageTimingsBuilder().WithPrefillMs(timings.PrefillMs).WithDecodeMs(timings.DecodeMs))
        }
        return EventEmission(builder.EventType, builder.BuildRawData(), builder.IsAlwaysEphemeral, context.Origin?.AgentId)
    }

    private func Elapsed(end int64?) float64? ->
        if let timestamp = end { Stopwatch.GetElapsedTime(started, timestamp).TotalMilliseconds } else { nil }

    private func OutputLimit() int64? {
        guard let limit = turn.MaxOutputTokens else { return nil }
        return if limit < float64(int64.MaxValue) { int64(limit) } else { nil }
    }

    private func InterTokenLatency() float64? {
        guard let first = firstToken else { return nil }
        return if tokenEvents > 1L {
            Stopwatch.GetElapsedTime(first, lastToken).TotalMilliseconds / float64(tokenEvents - 1L)
        } else { nil }
    }

    private func InputTokens(reported ProviderReportedUsage?) int64? {
        guard let count = reported?.InputTokens else { return nil }
        if turn.Route.ClientKind != ClientKind.Anthropic { return count }
        // Messages reports uncached input separately; other reducers report the inclusive count.
        let read = reported?.CacheReadTokens ?? 0L
        let write = reported?.CacheWriteTokens ?? 0L
        return if int64.MaxValue - count - read < write { nil } else { count + read + write }
    }

    private func FinishReason(result ModelAttemptResult?) string? {
        if let reducer = Anthropic { return reducer.ReportedFinishReason }
        let choices = result?.Response?.Completion.Choices
        return if choices != nil && choices.Count != 0 { choices[0].FinishReason } else { nil }
    }

    shared {
        private let emptyPayload JsonElement = JsonElement.Parse("{}")

        internal func RedactPayload(payload JsonElement, filter RedactionFilter, matcher MatcherSnapshot) JsonElement {
            try {
                let redacted = filter.RedactJsonValues(payload, matcher, "responseOrigin")
                if SessionEventRecordValidator.ValidatePayload("assistant.usage", redacted).IsValid { return redacted }
            } catch (JsonException) {}

            // Preserve required data; a failure here drops the event at its publication boundary.
            var safe = RedactField(filter, matcher, "model", payload.GetProperty("model"))
            for field in payload.EnumerateObject() {
                if field.NameEquals("model") { continue }
                try {
                    let value = if field.NameEquals("responseOrigin") { field.Value }
                        else { RedactField(filter, matcher, field.Name, field.Value).GetProperty(field.Name) }
                    let candidate = ContractWire.ReplacePropertyRaw(safe, field.Name, value)
                    if SessionEventRecordValidator.ValidatePayload("assistant.usage", candidate).IsValid { safe = candidate }
                } catch (JsonException) {
                    // This optional field cannot be redacted without changing its JSON structure.
                }
            }
            return safe
        }

        private func RedactField(filter RedactionFilter, matcher MatcherSnapshot, name string, value JsonElement) JsonElement ->
            filter.RedactJsonValues(ContractWire.ReplacePropertyRaw(emptyPayload, name, value), matcher, nil)
    }
}

internal shared class ModelInteractionType {
    internal func Classify(phase string, userInitiated bool) string -> switch phase {
        case "subagent": "conversation-subagent"
        case "compaction": "conversation-compaction"
        case "utility" or "advisor": "conversation-background"
        case "turnStart": if userInitiated { "conversation-user" } else { "conversation-agent" }
        default: "conversation-agent"
    }
}
