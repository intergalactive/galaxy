package Galaxy.Base.Tests

import Galaxy.Base.Redaction
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import Galaxy.Runtime.Tools
import Galaxy.Testing.Common
import System
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import System.Text.Json
import System.Threading.Tasks
import Xunit

public class BuiltinToolPlanTests {
    @Theory
    @InlineData(false, "bash,read_bash,stop_bash,list_bash,view,create,edit,grep,glob")
    @InlineData(true, "powershell,read_powershell,stop_powershell,list_powershell,view,create,edit,grep,glob")
    public func PlatformAndRequestedToolsNarrowEachImplementedRow(windows bool, expected string) {
        let facts = Facts(windows: windows)
        Assert.Equal(expected.Split(','), Names(BuiltinToolPlan.Assemble(facts)))
        for name in expected.Split(',') {
            Assert.Equal([]string{name}, Names(BuiltinToolPlan.Assemble(facts with { RequestedTools = ImmutableArray.Create(name) })))
        }
        Assert.Empty(BuiltinToolPlan.Assemble(facts with { RequestedTools = ImmutableArray[string].Empty }).Tools)
    }

    @Theory
    @InlineData("claude-sonnet-5.5", false, "claude-default")
    @InlineData("unknown-model", true, "local")
    @InlineData("gpt-5.6-sol", true, "gpt56")
    public func SelectedModelUsesSplitOnClaudeAndLocalEndpoints(id string, ollama bool, profile string) {
        let policies = ModelPolicyCatalog.BuiltIn
        let config = if ollama { ProviderConfig{Type: ProviderConfigType("openai"),
            BaseUrl: "http://localhost:11434/v1", ServerKind: ProviderConfigServerKind("ollama")} }
        else { ProviderConfig{Type: ProviderConfigType("anthropic"), BaseUrl: "https://api.anthropic.com"} }
        using let provider = ProviderConfiguration.Validate(config, RedactionFilter(TimeProvider.System), _ -> {})
        let policy = provider.ResolvePolicy(id, nil).Policy
        Assert.Equal(profile, policy.Profile)
        let variant = policies.ToolVariantFor(policy)
        Assert.Equal("split", variant.EditingToolsStyle)
        Assert.Equal("grep", variant.GrepToolName)
        Assert.Equal([]string{"view", "create", "edit", "grep", "glob"}, Names(BuiltinToolPlan.Assemble(
            Facts("rg", "glob", "create", "edit", "view") with { EditingStyle = variant.EditingToolsStyle, SearchName = variant.GrepToolName })))
    }

    @Fact
    public func LocalOverlayPreservesExplicitProviderOverrides() {
        let policies = ModelPolicyCatalog.BuiltIn
        let overrides = ImmutableDictionary[string, JsonElement].Empty.Add("editingToolsStyle", JsonElement.Parse("\"apply-patch\""))
        let explicitPolicy = policies.Resolve("gpt-5.6-sol", "openai", CatalogVendor.Unknown, localOrigin: true,
            toolConfigOverrides: overrides).Policy
        Assert.Equal(ModelToolVariant("apply-patch", "rg"), policies.ToolVariantFor(explicitPolicy))
        Assert.False(explicitPolicy.ToolConfigOverrides.ContainsKey("maxFuzzyLevel"))
    }

    @Fact
    public func WildcardsNeverRequestSubagentOnlyTools() {
        Assert.DoesNotContain("read_memories", Names(BuiltinToolPlan.Assemble(Facts("*", "builtin:*"))))
        Assert.Equal([]string{"read_memories"}, Names(BuiltinToolPlan.Assemble(Facts("read_memories", "read_memories"))))
    }

    @Fact
    public func FreeformFallbackHasExactRequiredInputSchemaAndNoGrammar() {
        let patch = BuiltinToolDescriptor("apply_patch", "Apply an edit.", false, false, IsCustom: true,
            Grammar: ToolGrammar("start: /.+/"))
        let facts = Facts("apply_patch", "view") with { EditingStyle = "apply-patch", SearchName = "rg" }
        Assert.Equal([]string{"view"}, Names(BuiltinToolPlan.Assemble(facts)))
        let fallback = BuiltinToolPlan.Assemble(facts, patch).Tools[0]
        let wire = BuiltinToolPlan.Serialize([]BuiltinToolDescriptor{fallback})[0]
        Assert.Equal("function", wire.GetProperty("type").GetString())
        let parameters = wire.GetProperty("function").GetProperty("parameters")
        Assert.Equal("input", parameters.GetProperty("required")[0].GetString())
        let input = Assert.Single(parameters.GetProperty("properties").EnumerateObject()).Value
        Assert.Equal("string", input.GetProperty("type").GetString())
        Assert.Equal("The tool input content", input.GetProperty("description").GetString())
        Assert.Null(fallback.Grammar)
        Assert.Same(patch, BuiltinToolPlan.Assemble(facts with { CustomTools = true }, patch).Tools[0])
    }

    @Fact
    public func CompositionKeepsBlocksAndStableTies() {
        let result = ToolOrder.Compose[string]([]string{"task", "advisor", "glob", "rg", "grep", "image_generation", "view"},
            []string{"mcp/z", "mcp/a"}, []string{"custom/z", "custom/a"}, []string{"tool_search_tool"}, (name string) -> name)
        Assert.Equal([]string{"view", "advisor", "image_generation", "rg", "grep", "glob", "task", "mcp/z", "mcp/a",
            "custom/z", "custom/a", "tool_search_tool"}, result.ToArray())
    }

    @Fact
    public async func SerializedToolArrayMatchesGoldenInSeparateProcesses() Task {
        let golden = (await File.ReadAllTextAsync(Path.Combine(AppContext.BaseDirectory, "builtin-tools.golden.json"))).TrimEnd('\r', '\n')
        let expected = Encoding.UTF8.GetBytes(golden)
        for i in 0 ... 2 {
            let options = ProcessStartInfo(RepoPaths.ResolveDotnetPath())
            options.UseShellExecute = false
            options.RedirectStandardOutput = true
            options.RedirectStandardError = true
            options.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "ToolSurfaceProbe.dll"))
            using let process = Process.Start(options)!!
            using let bytes = MemoryStream()
            let output = process.StandardOutput.BaseStream.CopyToAsync(bytes)
            let errors = process.StandardError.ReadToEndAsync()
            try {
                await process.WaitForExitAsync().WaitAsync(TestLiveness.Watchdog)
                Assert.True(process.ExitCode == 0, await errors)
                await output
                Assert.Equal(expected, bytes.ToArray())
            } finally {
                if !process.HasExited { process.Kill(true) }
            }
        }
    }

    private func Names(result BuiltinToolPlanResult) []string ->
        result.Tools.Select((tool BuiltinToolDescriptor) -> tool.Name).ToArray()

    private func Facts(params requested []string) BuiltinToolFacts -> Facts(false, requested)

    private func Facts(windows bool, params requested []string) BuiltinToolFacts ->
        BuiltinToolFacts(windows, false, "split", "grep", false,
            if requested.Length == 0 { default(ImmutableArray[string]) } else { ImmutableArray.CreateRange(requested) })
}
