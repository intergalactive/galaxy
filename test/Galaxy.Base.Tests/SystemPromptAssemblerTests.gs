package Galaxy.Base.Tests

import Galaxy.Runtime.Core.Prompts
import Galaxy.Testing.Common
import System
import System.Buffers
import System.IO
import System.Text.Encodings.Web
import System.Text.Json
import Xunit

public class SystemPromptAssemblerTests {
    @Theory
    @InlineData("minimal", "{}")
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
    public func SegmentsReconstructPromptWithNullDefaultsAndNoVersionSeparator() {
        let result = Assemble("{\"mode\":null,\"version\":null,\"enableEnvironmentContext\":null," +
            "\"modelId\":\"example\",\"systemMessageContent\":\"Host instruction.\"}")
        let combined = System.Text.StringBuilder()
        for segment in result.Segments { let _ = combined.Append(segment.Content).Append(segment.Separator) }
        Assert.Equal(result.SemanticSystemMessage, combined.ToString())
        Assert.StartsWith("<model_information>", result.SemanticSystemMessage)
        Assert.DoesNotContain("version_information", result.SemanticSystemMessage)
        Assert.DoesNotContain("environment_context", result.SemanticSystemMessage)
        Assert.Equal("model_information", result.Segments[0].Segment)
        Assert.Equal("host_system_message_content", result.Segments[1].Segment)
    }

    @Fact
    public func TrimsPromptWhitespaceAtBothEnds() {
        let result = Assemble("{\"systemMessageContent\":\"\\ufeff\\u3000body\\u3000\\ufeff\"}")
        Assert.Equal("body", result.SystemMessage)
        Assert.Equal("body", Assert.Single[PromptSegment](result.Segments).Content)
    }

    @Fact
    public func TrimsSdkAppendSectionAfterIdentity() {
        let result = Assemble("{\"version\":\"1.2.3\",\"systemMessageContent\":\"    Host instruction.\\u3000\\ufeff\"}")
        Assert.Equal("<version_information>Version number: 1.2.3</version_information>\n\n\nHost instruction.",
            result.SystemMessage)
    }

    @Fact
    public func ModelDisplayCopyIsOneLineOfEightyCharactersBeforeEscaping() {
        let name = "M<\n\"" + String('x', 116)
        let text = Assemble("{\"modelId\":\"vendor/example\",\"modelDisplayName\":" +
            JsonEncodedString(name) + "}").SystemMessage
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
