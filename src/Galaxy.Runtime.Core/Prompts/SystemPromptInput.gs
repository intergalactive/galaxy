package Galaxy.Runtime.Core.Prompts

import System.Collections.Immutable
import System.Text.Json

internal sealed class SystemPromptInput {
    internal prop Mode string { get; }
    internal prop GitRoot string { get; }
    internal prop ShellToolName string { get; }
    internal prop GlobToolName string { get; }
    internal prop GrepToolName string { get; }
    internal prop AskUserToolName string { get; }
    internal prop ExitPlanModeToolName string { get; }
    internal prop FetchDocumentationToolName string { get; }
    internal prop MemoryMode string { get; }
    internal prop SessionContextInstructions string { get; }
    internal prop ContextProfile string { get; }
    internal prop CurrentWorkingDirectory string { get; }
    internal prop OsType string { get; }
    internal prop SystemMessageContent string? { get; }
    internal prop CustomizationPhase string? { get; }
    internal prop TransformFailure string? { get; }
    internal prop Version string? { get; }
    internal prop Repository string? { get; }
    internal prop ModelId string? { get; }
    internal prop ModelPolicyId string? { get; }
    internal prop ModelDisplayName string? { get; }
    internal prop ToneAndStyle string? { get; }
    internal prop AdditionalInstructions string? { get; }
    internal prop ToolInstructions string? { get; }
    internal prop AutopilotAdditionalInstructions string? { get; }
    internal prop OrganizationCustomInstructions string? { get; }
    internal prop SessionSearchContext string? { get; }
    internal prop PlanPath string? { get; }
    internal prop AgentMode string? { get; }
    internal prop ClientName string? { get; }
    internal prop SessionTrailerId string? { get; }
    internal prop GitCommitTrailerInstructions string? { get; }
    internal prop SelectedAgentInstructions string? { get; }
    internal prop SubagentModelPreferences string? { get; }
    internal prop GeneralAgentNoTmpInstructions string? { get; }
    internal prop HasSectionTransform bool { get; }
    internal prop StabilityOrderedSystemPrompt bool { get; }
    internal prop EnableEnvironmentContext bool { get; }
    internal prop IsWindows bool { get; }
    internal prop HasGitHubRemote bool { get; }
    internal prop HasPullRequestTemplate bool { get; }
    internal prop HasInteractiveMode bool { get; }
    internal prop HasSystemNotifications bool { get; }
    internal prop HasMemory bool { get; }
    internal prop HasCanvasRenderer bool { get; }
    internal prop HasPlanMode bool { get; }
    internal prop HasAskUser bool { get; }
    internal prop HasTuiHints bool { get; }
    internal prop HasShellAuthentication bool { get; }
    internal prop ProgrammaticToolCalling bool { get; }
    internal prop ProgrammaticToolCallingAllTools bool { get; }
    internal prop ClientSideProgrammaticToolCalling bool { get; }
    internal prop HasExitPlanModeTool bool { get; }
    internal prop HasApplyPatchTool bool { get; }
    internal prop HasAskUserTool bool { get; }
    internal prop HasStoreMemoryTool bool { get; }
    internal prop HasFetchDocsTool bool { get; }
    internal prop HasRubberDuckSubagent bool { get; }
    internal prop RubberDuckUsesGptVariant bool { get; }
    internal prop HasTaskTool bool { get; }
    internal prop HasCodeSearchTool bool { get; }
    internal prop IsPowerShellShell bool { get; }
    internal prop SupportsPowerShell7Syntax bool { get; }
    internal prop SandboxGuidanceInUserMessage bool { get; }
    internal prop HasContentExclusion bool { get; }
    internal prop AutopilotActive bool { get; }
    internal prop AssistedPermissionsActive bool { get; }
    internal prop SandboxEnabled bool { get; }
    internal prop SandboxTurnedOff bool { get; }
    internal prop SandboxShellLocationDegraded bool { get; }
    internal prop VerifierEnabled bool { get; }
    internal prop VerifierReportClean bool { get; }
    internal prop HasUntrustedContentTools bool { get; }
    internal prop ProportionateTestsInstruction bool? { get; }
    internal prop OmitDocsInstruction bool? { get; }
    internal prop GithubReferenceEligible bool? { get; }
    internal prop SkillCharBudget int32? { get; }
    internal prop PromptTokenLimit int32? { get; }
    internal prop AdditionalDirectories ImmutableArray[string] { get; }
    internal prop AvailableTools ImmutableArray[string] { get; }
    internal prop LspLanguages ImmutableArray[string] { get; }
    internal prop SystemMessageContentBlocks ImmutableArray[JsonElement]? { get; }
    internal prop Tools ImmutableArray[JsonElement] { get; }
    internal prop ToolInstructionBlocks string? { get; }
    internal prop McpServerInstructions ImmutableArray[JsonElement] { get; }
    internal prop ConnectedIde JsonElement? { get; }
    internal prop GithubLayer JsonElement? { get; }
    internal prop CustomInstructions JsonElement? { get; }
    internal prop Memory JsonElement? { get; }
    internal prop Coauthor JsonElement? { get; }
    internal prop TransformResults JsonElement? { get; }
    internal prop Canvases ImmutableArray[JsonElement]? { get; }
    internal prop SystemMessageSections JsonElement { get; }
    internal prop Rules JsonElement? { get; }

    private init(value JsonElement) {
        CurrentWorkingDirectory = RequiredText(value, "currentWorkingDirectory")
        OsType = RequiredText(value, "osType")
        Mode = Text(value, "mode") ?? "append"
        GitRoot = Text(value, "gitRoot") ?? ""
        ShellToolName = Text(value, "shellToolName") ?? "bash"
        GlobToolName = Text(value, "globToolName") ?? "glob"
        GrepToolName = Text(value, "grepToolName") ?? "grep"
        AskUserToolName = Text(value, "askUserToolName") ?? "ask_user"
        ExitPlanModeToolName = Text(value, "exitPlanModeToolName") ?? "exit_plan_mode"
        FetchDocumentationToolName = Text(value, "fetchDocumentationToolName") ?? "fetch_cli_documentation"
        MemoryMode = Text(value, "memoryMode") ?? "system-prompt"
        SessionContextInstructions = Text(value, "sessionContextInstructions") ?? ""
        ContextProfile = Text(value, "contextProfile") ?? "full"
        SystemMessageContent = Text(value, "systemMessageContent")
        CustomizationPhase = Text(value, "customizationPhase")
        TransformFailure = Text(value, "transformFailure")
        Version = Text(value, "version")
        Repository = Text(value, "repository")
        ModelId = Text(value, "modelId")
        ModelPolicyId = Text(value, "modelPolicyId")
        ModelDisplayName = Text(value, "modelDisplayName")
        ToneAndStyle = Text(value, "toneAndStyle")
        AdditionalInstructions = Text(value, "additionalInstructions")
        ToolInstructions = Text(value, "toolInstructions")
        AutopilotAdditionalInstructions = Text(value, "autopilotAdditionalInstructions")
        OrganizationCustomInstructions = Text(value, "organizationCustomInstructions")
        SessionSearchContext = Text(value, "sessionSearchContext")
        PlanPath = Text(value, "planPath")
        AgentMode = Text(value, "agentMode")
        ClientName = Text(value, "clientName")
        SessionTrailerId = Text(value, "sessionTrailerId")
        GitCommitTrailerInstructions = Text(value, "gitCommitTrailerInstructions")
        SelectedAgentInstructions = Text(value, "selectedAgentInstructions")
        SubagentModelPreferences = Text(value, "subagentModelPreferences")
        GeneralAgentNoTmpInstructions = Text(value, "generalAgentNoTmpInstructions")
        HasSectionTransform = Flag(value, "hasSectionTransform")
        StabilityOrderedSystemPrompt = Flag(value, "stabilityOrderedSystemPrompt")
        EnableEnvironmentContext = Flag(value, "enableEnvironmentContext")
        IsWindows = Flag(value, "isWindows")
        HasGitHubRemote = Flag(value, "hasGitHubRemote")
        HasPullRequestTemplate = Flag(value, "hasPullRequestTemplate")
        HasInteractiveMode = Flag(value, "hasInteractiveMode")
        HasSystemNotifications = Flag(value, "hasSystemNotifications")
        HasMemory = Flag(value, "hasMemory")
        HasCanvasRenderer = Flag(value, "hasCanvasRenderer")
        HasPlanMode = Flag(value, "hasPlanMode")
        HasAskUser = Flag(value, "hasAskUser")
        HasTuiHints = Flag(value, "hasTuiHints")
        HasShellAuthentication = Flag(value, "hasShellAuthentication")
        ProgrammaticToolCalling = Flag(value, "programmaticToolCalling")
        ProgrammaticToolCallingAllTools = Flag(value, "programmaticToolCallingAllTools")
        ClientSideProgrammaticToolCalling = Flag(value, "clientSideProgrammaticToolCalling")
        HasExitPlanModeTool = Flag(value, "hasExitPlanModeTool")
        HasApplyPatchTool = Flag(value, "hasApplyPatchTool")
        HasAskUserTool = Flag(value, "hasAskUserTool")
        HasStoreMemoryTool = Flag(value, "hasStoreMemoryTool")
        HasFetchDocsTool = Flag(value, "hasFetchDocsTool")
        HasRubberDuckSubagent = Flag(value, "hasRubberDuckSubagent")
        RubberDuckUsesGptVariant = Flag(value, "rubberDuckUsesGptVariant")
        HasTaskTool = Flag(value, "hasTaskTool")
        HasCodeSearchTool = Flag(value, "hasCodeSearchTool")
        IsPowerShellShell = Flag(value, "isPowerShellShell")
        SupportsPowerShell7Syntax = Flag(value, "supportsPowerShell7Syntax", true)
        SandboxGuidanceInUserMessage = Flag(value, "sandboxGuidanceInUserMessage")
        HasContentExclusion = Flag(value, "hasContentExclusion")
        AutopilotActive = Flag(value, "autopilotActive")
        AssistedPermissionsActive = Flag(value, "assistedPermissionsActive")
        SandboxEnabled = Flag(value, "sandboxEnabled")
        SandboxTurnedOff = Flag(value, "sandboxTurnedOff")
        SandboxShellLocationDegraded = Flag(value, "sandboxShellLocationDegraded")
        VerifierEnabled = Flag(value, "verifierEnabled")
        VerifierReportClean = Flag(value, "verifierReportClean", true)
        HasUntrustedContentTools = Flag(value, "hasUntrustedContentTools")
        ProportionateTestsInstruction = OptionalFlag(value, "proportionateTestsInstruction")
        OmitDocsInstruction = OptionalFlag(value, "omitDocsInstruction")
        GithubReferenceEligible = OptionalFlag(value, "githubReferenceEligible")
        SkillCharBudget = Number(value, "skillCharBudget")
        PromptTokenLimit = Number(value, "promptTokenLimit")
        AdditionalDirectories = Texts(value, "additionalDirectories")
        AvailableTools = Texts(value, "availableTools")
        LspLanguages = Texts(value, "lspLanguages")
        SystemMessageContentBlocks = OptionalItems(value, "systemMessageContentBlocks")
        Tools = Items(value, "tools")
        ToolInstructionBlocks = Text(value, "toolInstructionBlocks")
        McpServerInstructions = Items(value, "mcpServerInstructions")
        ConnectedIde = Object(value, "connectedIde")
        GithubLayer = Object(value, "githubLayer")
        CustomInstructions = Object(value, "customInstructions")
        Memory = Object(value, "memory")
        Coauthor = Object(value, "coauthor")
        TransformResults = Object(value, "transformResults")
        Canvases = OptionalItems(value, "canvases")
        SystemMessageSections = Object(value, "systemMessageSections") ?? emptyObject
        Rules = Field(value, "rules")?.Clone()
    }

    shared {
        private let emptyObject JsonElement = JsonElement.Parse("{}")

        internal func Parse(value JsonElement) SystemPromptInput {
            if value.ValueKind != JsonValueKind.Object {
                throw JsonException("The system prompt input must be an object.")
            }
            return SystemPromptInput(value)
        }

        // Explicitly null members follow the same path as omitted fields.
        private func Field(value JsonElement, name string) JsonElement? ->
            if value.TryGetProperty(name, out let member) && member.ValueKind != JsonValueKind.Null {
                member
            } else { nil }

        private func Text(value JsonElement, name string) string? -> Field(value, name)?.GetString()

        private func RequiredText(value JsonElement, name string) string ->
            Text(value, name) ?? throw JsonException("Missing system prompt input: $name.")

        private func Flag(value JsonElement, name string, fallback bool = false) bool ->
            OptionalFlag(value, name) ?? fallback

        private func OptionalFlag(value JsonElement, name string) bool? -> Field(value, name)?.GetBoolean()

        private func Number(value JsonElement, name string) int32? -> Field(value, name)?.GetInt32()

        private func OfKind(value JsonElement, name string, kind JsonValueKind) JsonElement? {
            let field = Field(value, name)
            if let member = field {
                if member.ValueKind != kind { throw JsonException("Invalid system prompt input: $name.") }
            }
            return field
        }

        private func Object(value JsonElement, name string) JsonElement? ->
            OfKind(value, name, JsonValueKind.Object)?.Clone()

        private func OptionalItems(value JsonElement, name string) ImmutableArray[JsonElement]? {
            if let array = OfKind(value, name, JsonValueKind.Array) {
                let result = ImmutableArray.CreateBuilder[JsonElement]()
                for item in array.Clone().EnumerateArray() { result.Add(item) }
                return result.ToImmutable()
            }
            return nil
        }

        private func Items(value JsonElement, name string) ImmutableArray[JsonElement] ->
            OptionalItems(value, name) ?? ImmutableArray[JsonElement].Empty

        private func Texts(value JsonElement, name string) ImmutableArray[string] {
            if let array = OfKind(value, name, JsonValueKind.Array) {
                let result = ImmutableArray.CreateBuilder[string]()
                for item in array.EnumerateArray() {
                    result.Add(item.GetString() ?? throw JsonException("Null list item in system prompt input: $name."))
                }
                return result.ToImmutable()
            }
            return ImmutableArray[string].Empty
        }
    }
}
