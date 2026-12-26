package Galaxy.Base.Tests

import Galaxy.Runtime.Core.PromptPreparation
import System
import System.Collections.Generic
import System.Text.Json
import System.Text.Json.Nodes
import Xunit

public class PreparedPromptContextTests {
    @Theory
    @InlineData("assembler.version", "\"2\"")
    @InlineData("assembler.currentWorkingDirectory", "\"/other\"")
    @InlineData("assembler.additionalDirectories", "[\"/extra\"]")
    @InlineData("assembler.osType", "\"windows\"")
    @InlineData("assembler.isWindows", "true")
    @InlineData("assembler.modelId", "\"other-model\"")
    @InlineData("assembler.modelPolicyId", "\"other-policy\"")
    @InlineData("assembler.modelDisplayName", "\"Other Model\"")
    @InlineData("assembler.hasInteractiveMode", "true")
    @InlineData("assembler.enableEnvironmentContext", "true")
    @InlineData("assembler.systemMessageContent", "\"changed append content\"")
    @InlineData("variables.gitCommitTrailer.sessionId", "\"other-session\"")
    @InlineData("variables.gitCommitTrailer.clientName", "\"other-client\"")
    @InlineData("variables.gitCommitTrailer.coauthor", "{\"login\":\"author\",\"email\":\"a@example.test\"}")
    @InlineData("mode", "\"plan\"")
    @InlineData("workingDirectoryContext.trusted", "true")
    @InlineData("selectedModel.selectionId", "\"new-selection\"")
    @InlineData("selectedModel.providerId", "\"other-provider\"")
    @InlineData("effectiveModel.selectionId", "\"new-effective\"")
    @InlineData("effectiveModel.providerId", "\"other-provider\"")
    @InlineData("models", "[{\"selectionId\":\"other\"}]")
    @InlineData("settings", "{\"modelInstructionFile\":\"/other\"}")
    @InlineData("featureFlags", "{\"flag\":true}")
    @InlineData("capabilities", "[\"ask-user\"]")
    @InlineData("ambient", "{\"enableEnvironmentContext\":true}")
    @InlineData("allowTools", "[\"allowed\"]")
    @InlineData("denyTools", "[\"denied\"]")
    @InlineData("requestedTools", "[\"requested\"]")
    @InlineData("externalToolsDigest", "\"sha256:other\"")
    @InlineData("systemMessageConfig", "{\"content\":\"other\"}")
    @InlineData("providerSystemMessageConfig", "{\"content\":\"other\"}")
    @InlineData("skipCustomInstructions", "false")
    @InlineData("configSources", "[\"/other/config.json\"]")
    public func EachPreparedInputInvalidatesTheCache(path string, replacement string) {
        let cache = PreparedPromptCache()
        let original = cache.Prepare(JsonElement.Parse(Baseline()))
        let edited = JsonNode.Parse(Baseline())!!
        let parts = path.Split('.')
        var parent = edited
        for i in 0 ... (parts.Length - 1) { parent = parent[parts[i]]!! }
        parent[parts[parts.Length - 1]] = JsonNode.Parse(replacement)
        let next = cache.Prepare(JsonElement.Parse(edited.ToJsonString()))
        Assert.NotEqual(original.Fingerprint, next.Fingerprint)
        Assert.NotSame(original, next)
        if path == "assembler.systemMessageContent" { Assert.EndsWith("changed append content", next.SystemMessage) }
    }

    @Theory
    @InlineData(false, "PATH")
    @InlineData(false, "HOME")
    @InlineData(true, "USERPROFILE")
    @InlineData(false, "GH_HOST")
    public func EachRegisteredEnvironmentInputInvalidatesTheCache(windows bool, knob string) {
        let cache = PreparedPromptCache()
        let reads = List[string]()
        let inputs = JsonNode.Parse(Baseline())!!
        inputs["environment"] = SessionPromptInputs.EnvironmentInputs(windows, name -> {
            reads.Add(name)
            return nil
        })
        Assert.Equal([]string{"PATH", if windows { "USERPROFILE" } else { "HOME" }, "GH_HOST"}, reads.ToArray())
        let first = cache.Prepare(JsonElement.Parse(inputs.ToJsonString()))
        inputs["environment"] = SessionPromptInputs.EnvironmentInputs(windows, name -> if name == knob { "changed" } else { nil })
        let second = cache.Prepare(JsonElement.Parse(inputs.ToJsonString()))
        Assert.NotEqual(first.Fingerprint, second.Fingerprint)
        Assert.NotSame(first, second)
    }

    @Fact
    public func CanonicalJsonIgnoresObjectOrderEscapesAndDecimalSpelling() {
        let cache = PreparedPromptCache()
        let first = cache.Prepare(JsonElement.Parse(
            "{\"assembler\":{\"currentWorkingDirectory\":\"/work\",\"osType\":\"linux\",\"systemMessageContent\":\"hello\",\"modelId\":\"m\"}," +
            "\"settings\":{\"value\":5.00},\"variables\":{}}"))
        let second = cache.Prepare(JsonElement.Parse(
            "{\"variables\":{}, \"settings\":{\"value\":50E-1},\"assembler\":{\"modelId\":\"m\",\"systemMessageContent\":\"h\\u0065llo\"," +
            "\"osType\":\"linux\",\"currentWorkingDirectory\":\"/work\"}}"))
        Assert.Same(first, second)
    }

    private func Baseline() string ->
        "{\"assembler\":{\"version\":\"1\",\"currentWorkingDirectory\":\"/work\",\"additionalDirectories\":[],\"osType\":\"linux\"," +
        "\"isWindows\":false,\"modelId\":\"model\",\"modelPolicyId\":\"policy\",\"modelDisplayName\":\"Model\"," +
        "\"hasInteractiveMode\":false,\"enableEnvironmentContext\":false,\"systemMessageContent\":\"host content\"}," +
        "\"variables\":{\"gitCommitTrailer\":{\"sessionId\":\"session\",\"clientName\":\"client\"}},\"mode\":\"autopilot\"," +
        "\"workingDirectoryContext\":{\"trusted\":false},\"selectedModel\":{\"selectionId\":\"model\",\"providerId\":\"provider\"}," +
        "\"effectiveModel\":{\"selectionId\":\"model\",\"providerId\":\"provider\"},\"models\":[],\"settings\":{},\"featureFlags\":{}," +
        "\"capabilities\":[],\"ambient\":{},\"allowTools\":[],\"denyTools\":[],\"requestedTools\":null,\"externalToolsDigest\":null," +
        "\"systemMessageConfig\":null,\"providerSystemMessageConfig\":null,\"skipCustomInstructions\":true,\"configSources\":[]," +
        "\"environment\":{\"PATH\":\"/bin\",\"HOME\":\"/home\",\"GH_HOST\":null}}"
}
