package Galaxy.Runtime.Replay

import System
import System.Collections.Generic

public shared class ReplayRequestNormalizer {
    private const maxContentReplayPasses int32 = 4
    private let extraNormalizers PerTestExtraNormalizersRule = PerTestExtraNormalizersRule()
    private let rules []IReplayNormalizationRule = []IReplayNormalizationRule{
        // §1 Request-level comparison and canonicalization
        MessagesComparisonRule(),
        ResponseFormatCanonicalizationRule(),
        IgnoreModelRule(),
        IgnoreHeadersRule(),
        IgnoreRequestOptionsRule(),
        CanonicalEndpointRule(),

        // §2 Message-level normalizations
        SystemMessagePlaceholderRule(),
        UserContentPartsRule(),
        StripCurrentDatetimeRule(),
        StripReminderRule(),
        StripSystemReminderRule(),
        StripAgentInstructionsRule(),
        StripModeChangedNoticeRule(),
        StripGithubStatusRule(),
        StripLeadingPlanMarkerRule(),
        MemoriesBlockPreservationRule(),
        NativeCompactionPayloadDigestRule(),
        CompactionPromptRule(),
        BackgroundAgentNotificationRule(),
        SkillContextFrontmatterRule(),
        SkillContextAdditionalFilesSortRule(),
        McpSkillContextAliasRule(),
        UserWhitespaceAndEmptyDropRule(),
        ToolJsonEnvelopeRule(),
        ToolNonJsonTrimRule(),
        ConsecutiveToolRunOrderRule(),
        ToolCallIdNormalizationRule(),
        ToolCallArgumentsCompactRule(),
        AssistantReasoningIgnoreRule(),
        AssistantContentExactRule(),

        // §3 Environment-specific values
        WorkingDirectoryNormalizationRule(),
        RelativeWindowsPathRule(),
        ShellToolNameRule(),
        ReadShellToolNameRule(),
        BackgroundAgentIdRule(),
        PatchAndPathArgumentsRule(),

        // §4 Tool-result normalizers (built-in rows followed strictly by per-test extras)
        LargeOutputSpillPathRule(),
        InterruptedToolResultRule(),
        UnknownToolListSuffixRule(),
        BackgroundAgentStartSentenceRule(),
        GhAuthRequiredHelpRule(),
        ClearedToolResultPathRule(),
        ShellExitCodeMarkerRule(),
        ShellBackgroundStartedMarkerRule(),
        ShellOversizedOutputRule(),
        ReadShellOversizedOutputRule(),
        ReadAgentStatusCanonicalizationRule(),
        TestFixtureToolOutputRule(),
        extraNormalizers
    }

    public prop Rules IReadOnlyList[IReplayNormalizationRule] -> Array.AsReadOnly[IReplayNormalizationRule](rules)

    public func Normalize(
        input ReplayRequestInput,
        options ReplayNormalizationOptions? = nil
    ) NormalizedReplayRequest -> NormalizeCore(input, options ?? ReplayNormalizationOptions.Default, false)

    internal func NormalizeRecording(input ReplayRequestInput, options ReplayNormalizationOptions) NormalizedReplayRequest ->
        NormalizeCore(input, options, true)

    private func NormalizeCore(input ReplayRequestInput, options ReplayNormalizationOptions,
                               hasStoredToolText bool) NormalizedReplayRequest {
        ArgumentNullException.ThrowIfNull(input)
        let state = ReplayNormalizationState(input, options, hasStoredToolText)
        ApplyBuiltIns(state, false)
        StabilizeBuiltInContent(state)
        state.CompleteMcpSkillAliases?.Invoke()
        if !hasStoredToolText { extraNormalizers.Apply(state) }
        return state.BuildNormalizedRequest()
    }

    private func ApplyBuiltIns(state ReplayNormalizationState, contentReplay bool) {
        for rule in rules {
            if rule is PerTestExtraNormalizersRule {
                break
            }
            if state.HasStoredToolText && (rule is ToolNonJsonTrimRule || rule.Section == ReplayRuleSection.ToolResults) {
                continue
            }
            if contentReplay && (rule.Section == ReplayRuleSection.RequestComparison ||
                rule is ToolCallIdNormalizationRule || rule is McpSkillContextAliasRule) {
                continue
            }
            rule.Apply(state)
        }
    }

    private func StabilizeBuiltInContent(state ReplayNormalizationState) {
        var previous = ReplayJson.WriteCompact(state.Messages)
        for _ in 0 ... maxContentReplayPasses {
            state.BeginContentReplay()
            ApplyBuiltIns(state, true)
            let current = ReplayJson.WriteCompact(state.Messages)
            if string.Equals(previous, current, StringComparison.Ordinal) {
                return
            }
            previous = current
        }
        throw InvalidOperationException("Built-in replay content did not converge after $maxContentReplayPasses passes.")
    }

    public func NormalizeJson(
        requestJson string,
        options ReplayNormalizationOptions? = nil,
        headers IReadOnlyDictionary[string, string]? = nil,
        endpoint string? = nil
    ) NormalizedReplayRequest {
        return Normalize(ReplayRequestInput.Parse(requestJson, headers, endpoint), options)
    }
}
