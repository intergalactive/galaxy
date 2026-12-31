package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class PreparedPromptContextTests {
    @Fact
    public func CacheHitRetainsBuiltinProvenanceFromTheComposedSurface() {
        let cache = PreparedPromptCache()
        let document = JsonElement.Parse(
            "{\"assembler\":{\"currentWorkingDirectory\":\"/work\",\"osType\":\"linux\"},\"variables\":{}}")
        let tools = ImmutableArray.Create(
            SessionTool("bash", SessionToolSource.Builtin, JsonElement.Parse("{\"name\":\"bash\"}")),
            SessionTool("view", SessionToolSource.Custom, JsonElement.Parse("{\"name\":\"view\"}"), OverridesBuiltin: true))
        let first = cache.Prepare(PromptCapture(document, BuildTools: () ->
            SessionToolSurface(tools, ImmutableArray[string].Empty)))
        let second = cache.Prepare(PromptCapture(document, BuildTools: () -> throw InvalidOperationException("Cache miss")))
        Assert.Same(first, second)
        Assert.Equal("bash", Assert.Single(second.BuiltinToolNames!!))
    }

    @Theory
    @InlineData("mode", "mode")
    @InlineData("cwd", "assembler.currentWorkingDirectory")
    @InlineData("directories", "assembler.additionalDirectories")
    @InlineData("trusted", "workingDirectoryContext.trusted")
    @InlineData("selectedModel", "effectiveModel.selectionId")
    @InlineData("provider", "effectiveModel.providerId")
    @InlineData("modelList", "models")
    @InlineData("family", "modelFamily")
    @InlineData("settings", "settings")
    @InlineData("surrogateSetting", "settings.telemetry")
    @InlineData("flags", "featureFlags")
    @InlineData("capability", "capabilities")
    @InlineData("ambient", "ambient")
    @InlineData("client", "variables.gitCommitTrailer.clientName")
    @InlineData("allow", "allowTools")
    @InlineData("deny", "denyTools")
    @InlineData("requested", "requestedTools")
    @InlineData("external", "externalToolsDigest")
    @InlineData("append", "systemMessageConfig")
    @InlineData("modelAppend", "providerSystemMessageConfig")
    @InlineData("skip", "skipCustomInstructions")
    @InlineData("sources", "configSources")
    @InlineData("path", "environment.PATH")
    @InlineData("home", "environment.home")
    public async func CapturingAChangedRuntimeInputInvalidatesTheCache(input string, field string) Task {
        let cache = PreparedPromptCache()
        let baseline = await CaptureAsync("")
        let changed = await CaptureAsync(input)
        let property = if field == "environment.home" {
            "environment." + (if OperatingSystem.IsWindows() { "USERPROFILE" } else { "HOME" })
        } else { field }
        Assert.NotEqual(Value(baseline, property), Value(changed, property))
        if input == "family" { Assert.Equal(Value(baseline, "settings"), Value(changed, "settings")) }
        if input == "surrogateSetting" {
            Assert.Contains("\"head\\ud800\\ud800\"", Value(changed, property)!!, StringComparison.Ordinal)
        }
        let first = cache.Prepare(baseline)
        Assert.Same(first, cache.Prepare(baseline))
        let second = cache.Prepare(changed)
        Assert.NotEqual(first.Fingerprint, second.Fingerprint)
        Assert.NotSame(first, second)
    }

    @Fact
    public async func CapturesOptionsAtWireDepthAndOmitsAnUnvalidatedCoauthor() Task {
        let clock = ManualTimeProvider()
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        let knobs = EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]()), clock)
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock, knobs: knobs)
        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let depth = Limits.MaxJsonNestingDepth - 2
        let nested = String('[', depth) + "0" + String(']', depth)
        let options = JsonElement.Parse("{\"coauthor\":{\"login\":\"invalid login\",\"email\":\"not-an-email\"}," +
            "\"systemMessage\":{\"content\":\"text\",\"extra\":$nested}}", JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        let capture = await SessionPromptInputs(session.Route!!, options, knobs.ReadExact)
            .CaptureAsync(Work(clock), nil, nil, CancellationToken.None)
        Assert.Equal(nested, Value(capture, "systemMessageConfig.extra"))
        let prepared = PreparedPromptCache().Prepare(capture)
        Assert.EndsWith("text", prepared.SystemMessage)
        Assert.False(prepared.Variables.GetProperty("gitCommitTrailer").TryGetProperty("coauthor", out _))
    }

    @Fact
    public func CanonicalJsonIgnoresObjectOrderEscapesAndDecimalSpelling() {
        let cache = PreparedPromptCache()
        let first = cache.Prepare(PromptCapture(JsonElement.Parse(
            "{\"assembler\":{\"currentWorkingDirectory\":\"/work\",\"osType\":\"linux\",\"systemMessageContent\":\"hello\",\"modelId\":\"m\"}," +
            "\"settings\":{\"value\":5.00},\"variables\":{}}")))
        let second = cache.Prepare(PromptCapture(JsonElement.Parse(
            "{\"variables\":{}, \"settings\":{\"value\":50E-1},\"assembler\":{\"modelId\":\"m\",\"systemMessageContent\":\"h\\u0065llo\"," +
            "\"osType\":\"linux\",\"currentWorkingDirectory\":\"/work\"}}")))
        Assert.Same(first, second)
    }

    @Fact
    public func CanonicalJsonFingerprintsEscapedLoneSurrogates() {
        let lone = Fingerprint("[{\"b\":1,\"\\ud800\":\"\\udc00\"}]")
        Assert.Equal(lone, Fingerprint("[{\"\\uD800\":\"\\uDC00\",\"b\":1.0}]"))
        Assert.NotEqual(lone, Fingerprint("[{\"b\":1,\"\\ud801\":\"\\udc00\"}]"))
        Assert.NotEqual(lone, Fingerprint("[{\"b\":1,\"\\ud800\":\"\\udc01\"}]"))
        Assert.NotEqual(lone, Fingerprint("[{\"b\":1,\"\\\\ud800\":\"\\\\udc00\"}]"))
        Assert.NotEqual(Fingerprint("\"\\ud800\""), Fingerprint("\"\\ufffd\""))
    }

    private func Fingerprint(text string) string -> PreparedPromptCache.Fingerprint(JsonElement.Parse(text))

    private async func CaptureAsync(input string) Task[PromptCapture] {
        let clock = ManualTimeProvider()
        let env = Dictionary[string, string?]()
        if input == "path" { env["PATH"] = "/different/bin" }
        if input == "home" { env[if OperatingSystem.IsWindows() { "USERPROFILE" } else { "HOME" }] = "/different/home" }
        let knobs = EnvironmentKnobRegistry(LogEnvironment(env), clock)
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let source = if input == "sources" { TestTempDirectory("prompt-source", RepoPaths.FindRepoRoot()) } else { nil }
        if source != nil { File.WriteAllText(source.ChildPath("providers.json"), "{}") }
        let launch = LaunchConfiguration(
            additionalDirectories: if input == "directories" { []string{"/extra"} } else { nil },
            configSources: if source != nil { []string{source.Path} } else { nil })
        if input == "family" { launch.ModelFamily = "fixture-family" }
        let provider = if input == "provider" { "y" } else { "x" }
        let selected = if input == "selectedModel" { "other" } else { "sonnet" }
        let name = if input == "modelList" { "Changed other model" } else { "Other Model" }
        let fragment = switch input {
            case "capability": ",\"sessionCapabilities\":[\"interactive-mode\"]"
            case "ambient": ",\"enableEnvironmentContext\":true"
            case "requested": ",\"requestedTools\":[\"fixture\"]"
            case "external": ",\"tools\":[{\"name\":\"fixture\"}]"
            case "append": ",\"systemMessage\":{\"content\":\"appended\"}"
            default: ""
        }
        let modelPrompt = if input == "modelAppend" { ",\"systemMessage\":{\"content\":\"model text\"}" } else { "" }
        let client = if input == "client" { "another-client" } else { "test-client" }
        let options = JsonElement.Parse("{\"clientName\":\"$client\",\"model\":\"$provider/$selected\"," +
            "\"providers\":[{\"name\":\"$provider\",\"type\":\"anthropic\",\"baseUrl\":\"https://api.anthropic.com\",\"apiKey\":\"fixture-key\"}]," +
            "\"models\":[{\"provider\":\"$provider\",\"id\":\"sonnet\"$modelPrompt}," +
            "{\"provider\":\"$provider\",\"id\":\"other\",\"name\":\"$name\"}]$fragment}")
        using let engine = process.OpenEngine(launch, clock: clock, knobs: knobs)
        let flags = Dictionary[string, bool]()
        if input == "flags" { flags["galaxy_stable_mode_tools"] = true }
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, suppressStart: true,
            publicId: "fixture-session", overrides: flags, cwd: if input == "cwd" { "/different" } else { "/work" },
            settingsOptions: switch input {
                case "settings": JsonElement.Parse("{\"service\":{\"agent\":{\"retryPolicy\":{\"errorCodesToRetry\":[418]}}}}")
                case "surrogateSetting": JsonElement.Parse("{\"telemetry\":{\"head\\ud800\\ud800\":1}}")
                default: nil
            })
        let route = session.Route!!
        if input == "mode" { route.Mode.Current = SessionMode.Plan }
        if input == "trusted" { route.WorkingDirectory.Trusted = true }
        if input == "skip" { route.Settings.SkipCustomInstructions = false }
        if input == "allow" { route.Tools.Policy = SessionToolPolicy(ImmutableArray.Create("allowed"), ImmutableArray[string].Empty) }
        if input == "deny" { route.Tools.Policy = SessionToolPolicy(ImmutableArray[string].Empty, ImmutableArray.Create("denied")) }
        return await SessionPromptInputs(route, options, knobs.ReadExact).CaptureAsync(Work(clock), nil, nil, CancellationToken.None)
    }

    private func Work(clock TimeProvider) TurnRunWork ->
        TurnRunWork(ScriptedModelClient.Config(), ScriptedModelClient(clock, []ModelScript{}), ContinuationState())

    private func Value(capture PromptCapture, path string) string? {
        var element = capture.Document
        for name in path.Split('.') {
            if element.ValueKind != JsonValueKind.Object || !element.TryGetProperty(name, out let next) { return nil }
            element = next
        }
        return element.GetRawText()
    }
}
