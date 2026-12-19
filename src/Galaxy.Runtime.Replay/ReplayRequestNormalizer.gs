package Galaxy.Runtime.Replay

import System
import System.Collections.Generic

public shared class ReplayRequestNormalizer {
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
        PerTestExtraNormalizersRule()
    }

    public prop Rules IReadOnlyList[IReplayNormalizationRule] -> Array.AsReadOnly[IReplayNormalizationRule](rules)

    public func Normalize(
        input ReplayRequestInput,
        options ReplayNormalizationOptions? = nil
    ) NormalizedReplayRequest {
        ArgumentNullException.ThrowIfNull(input)
        let effective = options ?? ReplayNormalizationOptions.Default
        let state = ReplayNormalizationState(input, effective)
        for rule in rules {
            if rule is PerTestExtraNormalizersRule {
                state.CompleteMcpSkillAliases?.Invoke()
            }
            rule.Apply(state)
        }
        return state.BuildNormalizedRequest()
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
