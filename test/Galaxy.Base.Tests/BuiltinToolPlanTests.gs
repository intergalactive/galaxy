package Galaxy.Base.Tests

import Galaxy.Base.Redaction
import Galaxy.Base.Tools
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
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
    @Fact
    public func EveryRegisteredBuiltinNameUsesTheModelAlphabetAndLength() {
        let names = BuiltinToolPlan.Catalog().Select(tool -> tool.Name).ToArray()
        Assert.Contains("create", names)
        Assert.Contains("edit", names)
        Assert.Contains("grep", names)
        Assert.Contains("rg", names)
        Assert.Contains("glob", names)
        for name in names { Assert.Matches("\\A[A-Za-z0-9_-]{1,64}\\z", name) }
    }

    @Fact
    public func SearchDescriptionsMeetTheirContractsAndGuardIsOptIn() {
        let offered = BuiltinToolPlan.Assemble(Facts()).Tools
        let grep = Assert.Single(offered.Where(tool -> tool.Name == "grep"))
        let glob = Assert.Single(offered.Where(tool -> tool.Name == "glob"))
        let alias = Assert.Single(BuiltinToolPlan.Assemble(Facts() with { SearchName = "rg" }).Tools.Where(tool -> tool.Name == "rg"))
        Assert.Equal(grep.Description, alias.Description)
        Assert.Equal(grep.Instructions, alias.Instructions)
        Assert.Equal(grep.InputSchema.Value.GetRawText(), alias.InputSchema.Value.GetRawText())
        PromptContractCheck.Matches(grep.Description, PromptContract(8, []PromptDirective{
            PromptDirective("precise content search", (s string) -> s.Contains("precise") && s.Contains("content") && s.Contains("ripgrep"))
        }))
        PromptContractCheck.Matches(grep.Instructions!!, PromptContract(35, []PromptDirective{
            PromptDirective("ripgrep heading and three bullets", (s string) -> s.StartsWith("Ripgrep notes:\n") && s.Split('\n').Length == 4),
            PromptDirective("escape literal braces", (s string) -> s.Contains("Always escape") && s.Contains("interface\\{\\}")),
            PromptDirective("single line unless requested", (s string) -> s.Contains("single-line") && s.Contains("multiline: true")),
            PromptDirective("choose a mode; paths by default", (s string) -> s.Contains("deliberately") && s.Contains("files_with_matches"))
        }))
        Assert.DoesNotContain(".env", grep.Instructions!!)
        let guarded = Assert.Single(BuiltinToolPlan.Assemble(Facts() with { CredentialGuard = true }).Tools.Where(tool -> tool.Name == "grep"))
        Assert.StartsWith(grep.Instructions!! + "\n-", guarded.Instructions!!)
        Assert.Contains("named in `paths`, which asks the user first", guarded.Instructions!!)
        let grepParameters = grep.InputSchema.Value.GetProperty("properties")
        PromptContractCheck.Matches(ParameterDescriptions(grepParameters), PromptContract(120, []PromptDirective{
            PromptDirective("paths, default and invalid forms", (s string) -> s.Contains("working directory") && s.Contains("Never pass null or join")),
            PromptDirective("all output shapes", (s string) -> s.Contains("file paths") && s.Contains("content") && s.Contains("counts per file")),
            PromptDirective("filter examples and type aliases", (s string) -> s.Contains("*.{ts,tsx}") && s.Contains("`tsx` becomes `ts`") && s.Contains("`jsx`")),
            PromptDirective("limit and multiline defaults", (s string) -> s.Contains("first N results") && s.Contains("defaults to false"))
        }))
        for modeFlag in []string{"-A", "-B", "-C", "-n"} {
            Assert.Contains("requires content mode", grepParameters.GetProperty(modeFlag).GetProperty("description").GetString()!!)
        }
        Assert.Null(glob.Instructions)
        PromptContractCheck.Matches(glob.Description, PromptContract(7, []PromptDirective{
            PromptDirective("find files by glob", (s string) -> s.Contains("find files") && s.Contains("glob"))
        }))
        PromptContractCheck.Matches(ParameterDescriptions(glob.InputSchema.Value.GetProperty("properties")),
            PromptContract(40, []PromptDirective{
                PromptDirective("recursive, scoped, and brace examples", (s string) -> s.Contains("**/*.gs") &&
                    s.Contains("src/**/*.json") && s.Contains("**/*.{ts,tsx}")),
                PromptDirective("default and forbidden path inputs", (s string) -> s.Contains("working directory") && s.Contains("Never pass null or join"))
            }))
    }

    private func ParameterDescriptions(properties JsonElement) string ->
        string.Join(" ", properties.EnumerateObject().Select(field -> field.Value.GetProperty("description").GetString()!!))

    @Theory
    @InlineData(false, "bash")
    @InlineData(true, "powershell")
    public func ShellDescriptorsExposeOnlyThePlatformFamilyAndOrderedSchemas(windows bool, family string) {
        let tools = BuiltinToolPlan.Assemble(Facts() with { IsWindows = windows }).Tools
        let expected = [](string, []string, []string){
            (family, []string{"command", "description", "shellId", "mode", "detach", "initial_wait"}, []string{"command", "description"}),
            ("read_" + family, []string{"shellId", "delay", "until"}, []string{"shellId", "delay"}),
            ("stop_" + family, []string{"shellId"}, []string{"shellId"}),
            ("list_" + family, []string{}, []string{})}
        for (name, properties, required) in expected {
            let schema = Assert.Single(tools.Where(tool -> tool.Name == name)).InputSchema.Value
            Assert.Equal(properties, schema.GetProperty("properties").EnumerateObject().Select(field -> field.Name).ToArray())
            Assert.Equal(required, schema.GetProperty("required").EnumerateArray().Select(field -> field.GetString()).ToArray())
        }
        let other = if windows { "bash" } else { "powershell" }
        Assert.DoesNotContain(tools, tool -> tool.Name == other || tool.Name.EndsWith("_" + other, StringComparison.Ordinal))
    }

    @Fact
    public func GitHubAndCiReserveTheLastAssemblyRowsWithoutOfferingTools() {
        let rows = Enum.GetValues[BuiltinToolRow]()
        Assert.Equal(26, rows.Length)
        Assert.Equal(BuiltinToolRow.CodeIndex, rows[23])
        Assert.Equal(BuiltinToolRow.GitHub, rows[24])
        Assert.Equal(BuiltinToolRow.Ci, rows[25])

        let facts = Facts("github_pr_status", "github_ci_failures", "github_review_threads", "ci_run")
        Assert.Empty(BuiltinToolPlan.Materialize(BuiltinToolRow.GitHub, facts))
        Assert.Empty(BuiltinToolPlan.Materialize(BuiltinToolRow.Ci, facts))
        Assert.Empty(BuiltinToolPlan.Assemble(facts).Tools)
    }

    @Theory
    @InlineData(false, "bash,read_bash,stop_bash,list_bash,view,create,edit,grep,glob")
    @InlineData(true, "powershell,read_powershell,stop_powershell,list_powershell,view,create,edit,grep,glob")
    public func PlatformAndRequestedToolsNarrowEachImplementedRow(windows bool, expected string) {
        let facts = Facts() with { IsWindows = windows }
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
        let patch = BuiltinToolDefinition("apply_patch", "Apply an edit.", IsCustom: true, Grammar: "start: /.+/")
        let facts = Facts("apply_patch", "view") with { EditingStyle = "apply-patch", SearchName = "rg" }
        Assert.Equal([]string{"view"}, Names(BuiltinToolPlan.Assemble(facts)))
        let fallback = BuiltinToolPlan.Assemble(facts, patch).Tools[0]
        let wire = BuiltinToolPlan.Serialize([]BuiltinToolDefinition{fallback})[0]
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
        result.Tools.Select((tool BuiltinToolDefinition) -> tool.Name).ToArray()

    private func Facts(requested ...string) BuiltinToolFacts ->
        BuiltinToolFacts(false, false, "split", "grep", false,
            if requested.Length == 0 { default(ImmutableArray[string]) } else { ImmutableArray.CreateRange(requested) })
}
