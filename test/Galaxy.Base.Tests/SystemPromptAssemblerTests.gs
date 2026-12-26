package Galaxy.Base.Tests

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Prompts
import Galaxy.Testing.Common
import System
import System.Buffers
import System.IO
import System.Linq
import System.Text.Encodings.Web
import System.Text.Json
import System.Text.RegularExpressions
import Xunit

public class SystemPromptAssemblerTests {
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
        PromptContractCheck.Matches(text, PromptContract(11, []PromptDirective{
            Directive("Identify the agent as Galaxy", "\\b(?:are|am) Galaxy\\b"),
            Directive("Describe an AI agent for coding", "\\bAI agent\\b.*\\b(?:code|coding)\\b")
        }))
        let names = Regex.Matches(text, "(?<!^)\\b[A-Z][A-Za-z]*\\b").Select(match -> match.Value)
        Assert.Equal[string]([]string{"Galaxy", "AI"}, names)
    }

    @Fact
    public func InteractiveModeDescribesTheTool() {
        let text = SegmentText(Assemble("{\"hasInteractiveMode\":true}"), "interaction_mode")
        Assert.Equal(PromptStrings.Get(PromptStrings.Interactive), text)
        PromptContractCheck.Matches(text, PromptContract(12, []PromptDirective{
            Directive("Describe the interactive tool", "\\binteractive tool\\b"),
            Directive("Help users with software engineering work",
                "\\b(?:help|assist|support) users\\b.*\\bsoftware engineering\\b")
        }))
    }

    @Fact
    public func NonInteractiveModeExplainsHowToProceed() {
        let text = SegmentText(Assemble("{}"), "interaction_mode")
        Assert.Equal(PromptStrings.Get(PromptStrings.NonInteractive), text)
        PromptContractCheck.Matches(text, PromptContract(47, []PromptDirective{
            Directive("No channel for communicating with the user",
                "\\bno (?:channel|way)\\b[^.]*\\b(?:communicat\\w*|contact)\\b[^.]*\\buser\\b"),
            Directive("Complete the whole task before stopping",
                "\\b(?:do not|never) stop until\\b[^.]*\\bcomplet\\w*\\b[^.]*\\b(?:entire|whole) task\\b"),
            Directive("Do not pause for questions or confirmation",
                "\\b(?:do not|never) (?:pause|wait)\\b[^.]*\\bquestions\\b[^.]*\\bconfirmation\\b"),
            Directive("Make sensible assumptions and proceed independently",
                "\\b(?:reasonable|sensible) assumptions\\b[^.]*\\b(?:continue|proceed)\\b[^.]*\\b(?:on your own|autonomously)\\b")
        }))
    }

    @Fact
    public func TaskInstructionsDescribeTheJob() {
        let text = SegmentText(Assemble("{}"), "identity_task_instructions")
        Assert.Equal(PromptStrings.Get(PromptStrings.TaskInstructions), text)
        PromptContractCheck.Matches(text, PromptContract(10, []PromptDirective{
            Directive("Do what the user requested", "\\b(?:job|role|task)\\b.*\\b(?:carry out|complete|fulfill)\\b.*\\buser's request\\b")
        }))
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
            "identity_task_instructions", "host_system_message_content"}, result.Segments.Select(segment -> segment.Segment))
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
