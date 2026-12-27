package Galaxy.Runtime.Replay

import System
import System.Collections.Generic
import System.Text.Json.Nodes

internal class MessagesComparisonRule : IReplayNormalizationRule {
    public prop Id string -> "S1.01"
    public prop Section ReplayRuleSection -> ReplayRuleSection.RequestComparison
    public prop Name string -> "messages-compared"
    public prop Order int32 -> 1

    public func Apply(state ReplayNormalizationState) {
        if !(state.SourceBody["messages"] is JsonArray arr) {
            throw ArgumentException("Canonical replay request must contain a 'messages' array.")
        }
        if ReplayJson.Clone(arr) is JsonArray copy {
            state.Messages = copy
        } else {
            throw InvalidOperationException("Cloning the replay messages did not produce an array.")
        }
        for i in 0 ... state.Messages.Count {
            if state.Messages[i] is JsonObject msg {
                let role = ReplayJson.GetStringOrEmpty(msg, "role")
                if role == "tool" {
                    if state.ReplaySourceImageCounts != nil && state.ReplaySourceImageCounts.TryGetValue(i, out let count) {
                        state.OriginalSourceImageCounts.Add(msg, count)
                    }
                    if state.IsNormalizedReplay {
                        if state.ReplayToolInterruptions?.Contains(i) == true {
                            let _ = state.OriginalToolInterruptions.Add(msg)
                        }
                    } else {
                        state.TransformMessageTextParts(msg, text -> {
                            if CatalogRecognizers.IsInterruption(text) {
                                let _ = state.OriginalToolInterruptions.Add(msg)
                            }
                            return text
                        }, soleText: true)
                    }
                } else if role == "user" && state.ReplayRelocatedImages != nil &&
                          state.ReplayRelocatedImages.TryGetValue(i, out let origin) {
                    state.OriginalRelocatedImages.Add(msg, origin)
                }
            }
        }
    }
}

internal class ResponseFormatCanonicalizationRule : IReplayNormalizationRule {
    public prop Id string -> "S1.02"
    public prop Section ReplayRuleSection -> ReplayRuleSection.RequestComparison
    public prop Name string -> "response-format-canonicalized"
    public prop Order int32 -> 2

    public func Apply(state ReplayNormalizationState) {
        state.HasResponseFormat = state.SourceBody.TryGetPropertyValue("response_format", out let rf)
        state.ResponseFormat = if rf == nil { nil } else { ReplayJson.FlattenResponseFormat(rf) }
    }
}

internal class IgnoreModelRule : IReplayNormalizationRule {
    public prop Id string -> "S1.03"
    public prop Section ReplayRuleSection -> ReplayRuleSection.RequestComparison
    public prop Name string -> "model-ignored"
    public prop Order int32 -> 3

    public func Apply(state ReplayNormalizationState) {
        let _ = state.SourceBody.Remove("model")
    }
}

internal class IgnoreHeadersRule : IReplayNormalizationRule {
    public prop Id string -> "S1.04"
    public prop Section ReplayRuleSection -> ReplayRuleSection.RequestComparison
    public prop Name string -> "headers-ignored"
    public prop Order int32 -> 4

    public func Apply(state ReplayNormalizationState) {
        let _ = state.SourceBody.Remove("headers")
    }
}

internal class IgnoreRequestOptionsRule : IReplayNormalizationRule {
    public prop Id string -> "S1.05"
    public prop Section ReplayRuleSection -> ReplayRuleSection.RequestComparison
    public prop Name string -> "request-options-ignored"
    public prop Order int32 -> 5

    private let ignoredKeys []string = []string{
        "tools", "tool_choice", "temperature", "top_p", "frequency_penalty", "presence_penalty",
        "max_tokens", "max_completion_tokens", "max_output_tokens", "reasoning", "reasoning_effort",
        "thinking", "thinking_budget", "think", "chat_template_kwargs", "cache_control",
        "prompt_cache_key", "stream", "stream_options", "parallel_tool_calls", "seed",
        "service_tier", "verbosity", "store", "metadata", "user", "n", "stop", "logprobs",
        "top_logprobs", "logit_bias"
    }

    public func Apply(state ReplayNormalizationState) {
        for key in ignoredKeys {
            let _ = state.SourceBody.Remove(key)
        }
    }
}

internal class CanonicalEndpointRule : IReplayNormalizationRule {
    public prop Id string -> "S1.06"
    public prop Section ReplayRuleSection -> ReplayRuleSection.RequestComparison
    public prop Name string -> "canonical-endpoint"
    public prop Order int32 -> 6

    private let transportKeys []string = []string{
        "endpoint", "wire", "wireApi", "clientKind"
    }

    public func Apply(state ReplayNormalizationState) {
        for key in transportKeys {
            let _ = state.SourceBody.Remove(key)
        }
    }
}
