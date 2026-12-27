package Galaxy.Base.Tests

import Galaxy.Base.Strings
import Galaxy.Base.Tools
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Prompts
import Galaxy.Testing.Common
import System
import System.Buffers
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Text.Encodings.Web
import System.Text.Json
import System.Text.Json.Nodes
import System.Text.RegularExpressions
import Xunit

public class SystemPromptAssemblerTests {
    @Fact
    public func TwoBlockLayoutMovesIdentityAndUsesTheFirstLimitationsBoundary() {
        let version = "<version_information>1<version_information>preview</version_information></version_information>"
        let model = "<model_information>Example</model_information>"
        let environment = "<environment_context></environment_context>"
        let boundary = "<environment_limitations>safety</environment_limitations>"
        let latter = "<environment_limitations>appended text</environment_limitations>"
        let prompt = "identity\n\n$version\n\n$model\n\n$environment\n\ntask\n$boundary\n\n$latter"
        let blocks = SystemPromptLayout.TwoBlocks(prompt)!!
        Assert.Equal(2, blocks.Blocks.Count)
        Assert.Equal("identity\n\ntask\n$boundary", blocks.Blocks[0].Content)
        Assert.Equal("$version\n\n$model\n\n$environment\n\n$latter", blocks.Blocks[1].Content)
        Assert.True(blocks.Blocks[0].Raw.GetProperty("isStatic").GetBoolean())
        Assert.False(blocks.Blocks[1].Raw.GetProperty("isStatic").GetBoolean())
        Assert.Equal(blocks.Flatten(), SystemPromptLayout.TwoBlocks(blocks.Flatten())!!.Flatten())
        Assert.Null(SystemPromptLayout.TwoBlocks("identity\n\n$version"))
        Assert.Null(SystemPromptLayout.TwoBlocks("identity\n\n$boundary"))
    }

    @Theory
    @InlineData("non-interactive", "{}")
    @InlineData("non-interactive", "{\"hasInteractiveMode\":false}")
    @InlineData("interactive", "{\"hasInteractiveMode\":true}")
    @InlineData("version-and-model", "{\"version\":\"1.2.3\",\"modelId\":\"vendor/example\",\"modelDisplayName\":\"Example\"}")
    @InlineData("environment-enabled", "{\"modelId\":\"vendor/example\",\"modelDisplayName\":\"Example\",\"enableEnvironmentContext\":true}")
    @InlineData("environment-default", "{\"modelId\":\"vendor/example\",\"modelDisplayName\":\"Example\"}")
    public func MatchesRawGolden(name string, options string) {
        let result = Assemble(options)
        let path = Path.Combine(RepoPaths.FindRepoRoot(), "test", "Galaxy.Base.Tests", "Goldens",
            "system-prompt-$name.request.golden.json")
        RequestGolden.MatchesFile(path, RequestBytes(result.SystemMessage), RequestComparisonMode.Raw)
    }

    @Fact
    public func PreambleIdentifiesOnlyGalaxy() {
        let text = SegmentText(Assemble("{}"), "identity_preamble")
        Assert.Equal(PromptStrings.Get(PromptStrings.Preamble), text)
        PromptContractCheck.Matches(text, PreambleContract())
    }

    @Fact
    public func InteractiveModeDescribesTheTool() {
        let text = SegmentText(Assemble("{\"hasInteractiveMode\":true}"), "interaction_mode")
        Assert.Equal(PromptStrings.Get(PromptStrings.Interactive), text)
        PromptContractCheck.Matches(text, PromptContract(12, []PromptDirective{
            ApprovedText("Describe an interactive tool that helps users with software engineering",
                "As an interactive tool, you (?:help|assist|support) users with software engineering(?: work)?")
        }))
    }

    @Fact
    public func NonInteractiveModeExplainsHowToProceed() {
        let text = SegmentText(Assemble("{}"), "interaction_mode")
        Assert.Equal(PromptStrings.Get(PromptStrings.NonInteractive), text)
        PromptContractCheck.Matches(text, NonInteractiveContract())
    }

    @Fact
    public func TaskInstructionsDescribeTheJob() {
        let text = SegmentText(Assemble("{}"), "identity_task_instructions")
        Assert.Equal(PromptStrings.Get(PromptStrings.TaskInstructions), text)
        PromptContractCheck.Matches(text, TaskContract())
    }

    @Fact
    public func ToolInstructionsMatchGoldenInOfferOrder() {
        let fixtures = ImmutableArray.Create(
            BuiltinToolDefinition("z_first", "first", Instructions: "First guidance."),
            BuiltinToolDefinition("silent", "no guidance"),
            BuiltinToolDefinition("a_last", "last", Instructions: "Last guidance."))
        let external = SessionToolComposition.External(JsonElement.Parse(
            "[{\"name\":\"outside\",\"description\":\"external\",\"instructions\":\"Do not render.\"}]"))
        let policy = SessionToolPolicy(ImmutableArray.Create("builtin:*", "custom:*"), ImmutableArray[string].Empty)
        let surface = SessionToolComposition.Compose(SessionToolComposition.Builtins(fixtures, BuiltinToolPlan.Serialize(fixtures)),
            ImmutableArray[SessionTool].Empty, external, policy, SessionToolSelection.Default)
        Assert.Equal[string]([]string{"z_first", "silent", "a_last", "outside"}, surface.Tools.Select(tool -> tool.Name))
        let input = JsonObject()
        input["toolInstructionBlocks"] = JsonValue.Create(surface.PromptBlocks())
        let result = Assemble(input.ToJsonString())
        Assert.Equal(PromptStrings.Get(PromptStrings.ToolInstructionsIntro), SegmentText(result, "tool_intro"))
        let section = string.Concat(result.Segments.Where(segment -> segment.Segment is "tool_intro" or "tool_instructions")
            .Select(segment -> segment.Content + segment.Separator))
        Assert.Equal("You have access to tools, and instructions for using some of those tools are provided below.\n" +
            "<tools>\n<z_first>\nFirst guidance.\n</z_first>\n<a_last>\nLast guidance.\n</a_last>\n</tools>", section)
    }

    @Fact
    public func PreambleContractRejectsAnotherProductAtTheStart() {
        let failures = PromptContractCheck.Check("Cursor: you are Galaxy, an AI agent for coding.", PreambleContract())
        Assert.Equal("Missing directive: Identify only Galaxy as an AI coding agent", Assert.Single[string](failures))
    }

    @Fact
    public func NonInteractiveContractRejectsProhibitingIndependentWork() {
        let text = PromptStrings.Get(PromptStrings.NonInteractive).Replace(
            "you should make reasonable assumptions and continue the work on your own",
            "do not make reasonable assumptions or continue the work on your own")
        let failures = PromptContractCheck.Check(text, NonInteractiveContract())
        Assert.Contains("Missing directive: Make sensible assumptions and proceed independently", failures)
    }

    @Fact
    public func NonInteractiveContractRejectsAppendedConfirmationException() {
        let text = PromptStrings.Get(PromptStrings.NonInteractive) +
            "For irreversible actions, pause and ask the user to confirm."
        let failures = PromptContractCheck.Check(text, NonInteractiveContract())
        Assert.Equal("Missing directive: Use only approved non-interactive clauses", Assert.Single[string](failures))
    }

    @Fact
    public func TaskContractRejectsNegatingTheUsersRequest() {
        let failures = PromptContractCheck.Check("Your job is not to carry out the user's request.", TaskContract())
        Assert.Equal("Missing directive: Do what the user requested", Assert.Single[string](failures))
    }

    @Fact
    public func SegmentsReconstructPromptWithNullDefaultsAndNoVersionSeparator() {
        let result = Assemble("{\"mode\":null,\"version\":null,\"enableEnvironmentContext\":null," +
            "\"modelId\":\"example\",\"systemMessageContent\":\"Host instruction.\"}")
        let combined = System.Text.StringBuilder()
        for segment in result.Segments { let _ = combined.Append(segment.Content).Append(segment.Separator) }
        Assert.Equal(result.SemanticSystemMessage, combined.ToString())
        Assert.DoesNotContain("version_information", result.SemanticSystemMessage)
        Assert.DoesNotContain("environment_context", result.SemanticSystemMessage)
        Assert.Equal[string]([]string{"identity_preamble", "interaction_mode", "model_information",
            "identity_task_instructions", "environment_limitations", "host_system_message_content"},
            result.Segments.Select(segment -> segment.Segment))
    }

    @Fact
    public func TrimsPromptWhitespaceAtBothEnds() {
        let result = Assemble("{\"systemMessageContent\":\"\\ufeff\\u3000body\\u3000\\ufeff\"}")
        Assert.EndsWith("\n\nbody", result.SystemMessage)
        Assert.Equal("body", SegmentText(result, "host_system_message_content"))
    }

    @Fact
    public func TrimsSdkAppendSectionAfterIdentity() {
        let result = Assemble("{\"version\":\"1.2.3\",\"systemMessageContent\":\"    Host instruction.\\u3000\\ufeff\"}")
        Assert.EndsWith("\n\nHost instruction.", result.SystemMessage)
        Assert.Equal("Host instruction.", SegmentText(result, "host_system_message_content"))
        Assert.Equal("\n\n", result.Segments.Single(segment -> segment.Segment == "identity_task_instructions").Separator)
    }

    @Fact
    public func ModelDisplayCopyIsOneLineOfEightyCharactersBeforeEscaping() {
        let name = "M<\n\"" + String('x', 116)
        let text = SegmentText(Assemble("{\"modelId\":\"vendor/example\",\"modelDisplayName\":" +
            JsonEncodedString(name) + "}"), "model_information")
        let tail = String('x', 76)
        Assert.Contains("<model name=\"M&lt; &quot;$tail\" id=\"vendor/example\" />", text)
        Assert.Contains("I'm running M&lt; \"$tail (vendor/example).", text)
        PromptContractCheck.Matches(text, PromptContract(45, []PromptDirective{
            PromptDirective("Answer model questions with the name and ID", (value string) ->
                value.Contains("display name and model ID", StringComparison.Ordinal)),
            PromptDirective("Mention switches and answer for the current model", (value string) ->
                value.Contains("mention the switch", StringComparison.Ordinal) &&
                value.Contains("identify the current model", StringComparison.Ordinal))
        }))
    }

    private func SegmentText(result SystemPromptResult, id string) string ->
        result.Segments.Single(segment -> segment.Segment == id).Content

    private func PreambleContract() PromptContract -> PromptContract(11, []PromptDirective{
        ApprovedText("Identify only Galaxy as an AI coding agent",
            "You are (?-i:Galaxy), an AI agent (?:that works on code|for coding)")
    })

    private func NonInteractiveContract() PromptContract {
        let noChannel = "You have no (?:channel for communicating with|way to contact) the user"
        let completeTask = "(?:Do not stop until you have completed the (?:entire|whole) task|" +
            "Complete the (?:entire|whole) task before stopping)"
        let noQuestions = "Do not (?:pause|wait) to ask questions or (?:request|seek) confirmation"
        let proceedIndependently =
            "(?:(?:Where|When) details are missing, )?(?:you should )?make (?:reasonable|sensible) assumptions and " +
            "(?:continue the work|proceed) (?:on your own|autonomously)"
        let approved = "(?:" + string.Join("|", []string{noChannel, completeTask, noQuestions, proceedIndependently}) + ")"
        return PromptContract(47, []PromptDirective{
            Sentence("No channel for communicating with the user", noChannel),
            Sentence("Complete the whole task before stopping", completeTask),
            Sentence("Do not pause for questions or confirmation", noQuestions),
            Sentence("Make sensible assumptions and proceed independently", proceedIndependently),
            ApprovedText("Use only approved non-interactive clauses", approved, true)
        })
    }

    private func TaskContract() PromptContract -> PromptContract(10, []PromptDirective{
        ApprovedText("Do what the user requested",
            "Your (?:job|role|task) is to (?:carry out|complete|fulfill) the user's request")
    })

    private func ApprovedText(name string, body string, multiple bool = false) PromptDirective {
        let sentence = "(?:" + body + ")\\."
        let continuation = if multiple { "(?:\\s+" + sentence + ")*" } else { "" }
        return Directive(name, "\\A" + sentence + continuation + "\\s*\\z")
    }

    private func Sentence(name string, body string) PromptDirective ->
        Directive(name, "(?:\\A|[.!?]\\s+)(?:" + body + ")\\.(?=\\s|\\z)")

    private func Directive(name string, pattern string) PromptDirective ->
        PromptDirective(name, (text string) -> Regex.IsMatch(text, pattern, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))

    private func Assemble(options string) SystemPromptResult {
        let json = "{\"currentWorkingDirectory\":\"/workspace\",\"osType\":\"Linux\"" +
            (if options == "{}" { "}" } else { "," + options.Substring(1) })
        return SystemPromptAssembler.Assemble(SystemPromptInput.Parse(JsonElement.Parse(json)))
    }

    private func JsonEncodedString(text string) string -> "\"" + JsonEncodedText.Encode(text).ToString() + "\""

    private func RequestBytes(prompt string) []uint8 {
        let bytes = ArrayBufferWriter[uint8]()
        using let json = Utf8JsonWriter(bytes, JsonWriterOptions{Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping})
        json.WriteStartObject()
        json.WriteStartArray("messages")
        if prompt.Length != 0 {
            json.WriteStartObject()
            json.WriteString("role", "system")
            json.WriteString("content", prompt)
            json.WriteEndObject()
        }
        json.WriteEndArray()
        json.WriteEndObject()
        json.Flush()
        return bytes.WrittenSpan.ToArray()
    }
}
