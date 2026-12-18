package Spike.S1.Tests

import Galaxy.Testing.Common
import System
import System.IO
import System.Text.Json
import System.Text.RegularExpressions
import System.Threading.Tasks
import Xunit

public class CompilerAndAnalyzerProbeTests {
    @Fact
    public async func AwaitInsideLock_RejectedAtCompileTimeWithGS0575() Task {
        let root = RepoPaths.FindRepoRoot()
        let fixture = Path.Combine(
            root,
            "spikes",
            "S1-transport",
            "Fixtures",
            "AwaitInLockFixture",
            "AwaitInLockFixture.gsproj"
        )
        using let temp = TestTempDirectory("probe-await-in-lock")
        let artifactsDir = temp.ChildPath("artifacts")

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.Add("build")
        options.Arguments.Add(fixture)
        options.Arguments.Add("-c")
        options.Arguments.Add("Release")
        options.Arguments.Add("-nr:false")
        options.Arguments.Add("--nologo")
        options.Arguments.Add("-p:UseArtifactsOutput=true")
        options.Arguments.Add("-p:ArtifactsPath=$artifactsDir")

        let result = await ChildProcessRunner.RunAsync(options)
        let combined = result.StdoutUtf8 + "\n" + result.StderrUtf8

        Assert.NotEqual(0, result.ExitCode)
        Assert.Contains("GS0575", combined, StringComparison.Ordinal)
        Assert.Contains("CS1996", combined, StringComparison.Ordinal)
    }

    @Fact
    public async func RoslynAnalyzerFamilies_EmpiricalBehaviorOnGsproj() Task {
        let root = RepoPaths.FindRepoRoot()
        let fixture = Path.Combine(
            root,
            "spikes",
            "S1-transport",
            "Fixtures",
            "AnalyzerProbeFixture",
            "AnalyzerProbeFixture.gsproj"
        )
        let rid = RepoPaths.GetCurrentPortableRid()
        using let temp = TestTempDirectory("probe-analyzers")
        let buildArtifacts = temp.ChildPath("build")

        // 1. Build AnalyzerProbeFixture (which intentionally triggers CA1305/CA1822, xUnit2000, IL2026/IL3050,
        // and uses @GeneratedRegex). Under TreatWarningsAsErrors=true, a zero-warning build proves Roslyn
        // DiagnosticAnalyzers do not emit diagnostics in gsc/gsgen while Roslyn Source Generators DO execute via gsgen.
        let buildOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        buildOptions.WorkingDirectory = root
        buildOptions.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        buildOptions.Arguments.Add("build")
        buildOptions.Arguments.Add(fixture)
        buildOptions.Arguments.Add("-c")
        buildOptions.Arguments.Add("Release")
        buildOptions.Arguments.Add("-nr:false")
        buildOptions.Arguments.Add("--nologo")
        buildOptions.Arguments.Add("-p:UseArtifactsOutput=true")
        buildOptions.Arguments.Add("-p:ArtifactsPath=$buildArtifacts")

        let buildResult = await ChildProcessRunner.RunAsync(buildOptions)
        let buildCombined = buildResult.StdoutUtf8 + "\n" + buildResult.StderrUtf8
        Assert.True(buildResult.ExitCode == 0, "AnalyzerProbeFixture build failed:\n$buildCombined")
        Assert.DoesNotContain("CA1305", buildCombined, StringComparison.Ordinal)
        Assert.DoesNotContain("CA1822", buildCombined, StringComparison.Ordinal)
        Assert.DoesNotContain("xUnit2000", buildCombined, StringComparison.Ordinal)
        Assert.DoesNotContain("IL2026", buildCombined, StringComparison.Ordinal)
        Assert.DoesNotContain("IL3050", buildCombined, StringComparison.Ordinal)

        // Verify @GeneratedRegex source generator produced generated .g.gs files and executes cleanly.
        let generatedFiles = Directory.GetFiles(buildArtifacts, "*RegexGenerator*.g.gs", SearchOption.AllDirectories)
        Assert.True(generatedFiles.Length > 0, "Expected gsgen to emit RegexGenerator .g.gs files.")

        let builtDll = Directory.GetFiles(
            Path.Combine(buildArtifacts, "bin", "AnalyzerProbeFixture"),
            "AnalyzerProbeFixture.dll",
            SearchOption.AllDirectories
        )[0]
        let runOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        runOptions.WorkingDirectory = root
        runOptions.Arguments.Add(builtDll)
        let runResult = await ChildProcessRunner.RunAsync(runOptions)
        Assert.Equal(0, runResult.ExitCode)
        Assert.Contains("SOURCE_GEN_REGEX_MATCH=True", runResult.StdoutUtf8, StringComparison.Ordinal)

        // 2. Inspect MSBuild items resolved by _GsharpResolveAnalyzers.
        let inspectOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        inspectOptions.WorkingDirectory = root
        inspectOptions.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        inspectOptions.Arguments.Add("msbuild")
        inspectOptions.Arguments.Add(fixture)
        inspectOptions.Arguments.Add("-nr:false")
        inspectOptions.Arguments.Add("--nologo")
        inspectOptions.Arguments.Add("-p:Configuration=Release")
        inspectOptions.Arguments.Add("-p:UseArtifactsOutput=true")
        inspectOptions.Arguments.Add("-p:ArtifactsPath=$buildArtifacts")
        inspectOptions.Arguments.Add("-t:_GsharpResolveAnalyzers")
        inspectOptions.Arguments.Add("-getProperty:EffectiveAnalysisLevel")
        inspectOptions.Arguments.Add("-getItem:Analyzer,GsharpAnalyzer,GsharpCodeAnalyzer")

        let inspectResult = await ChildProcessRunner.RunAsync(inspectOptions)
        Assert.True(
            inspectResult.ExitCode == 0,
            "MSBuild analyzer inspection failed:\n${inspectResult.StdoutUtf8}\n${inspectResult.StderrUtf8}"
        )

        using let doc = JsonDocument.Parse(inspectResult.StdoutUtf8)
        let props = doc.RootElement.GetProperty("Properties")
        Assert.Equal("", props.GetProperty("EffectiveAnalysisLevel").GetString())

        let items = doc.RootElement.GetProperty("Items")
        Assert.Equal(0, items.GetProperty("Analyzer").GetArrayLength())
        Assert.Equal(0, items.GetProperty("GsharpCodeAnalyzer").GetArrayLength())

        let gsharpAnalyzersJson = items.GetProperty("GsharpAnalyzer").GetRawText()
        Assert.Contains("ILLink.RoslynAnalyzer.dll", gsharpAnalyzersJson, StringComparison.Ordinal)
        Assert.Contains("xunit.analyzers.dll", gsharpAnalyzersJson, StringComparison.Ordinal)
        Assert.Contains("System.Text.RegularExpressions.Generator.dll", gsharpAnalyzersJson, StringComparison.Ordinal)
        Assert.DoesNotContain("Microsoft.CodeAnalysis.NetAnalyzers", gsharpAnalyzersJson, StringComparison.Ordinal)

        // 3. Verify IL-level NativeAOT analysis (IlcCompile) catches IL2026 & IL3050 on reflection JSON.
        let aotArtifacts = temp.ChildPath("aot")
        let restoreAot = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        restoreAot.WorkingDirectory = root
        restoreAot.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        restoreAot.Arguments.Add("restore")
        restoreAot.Arguments.Add(fixture)
        restoreAot.Arguments.Add("-r")
        restoreAot.Arguments.Add(rid)
        restoreAot.Arguments.Add("-nr:false")
        restoreAot.Arguments.Add("--nologo")
        restoreAot.Arguments.Add("-p:PublishAot=true")
        restoreAot.Arguments.Add("-p:UseArtifactsOutput=true")
        restoreAot.Arguments.Add("-p:ArtifactsPath=$aotArtifacts")
        let restoreResult = await ChildProcessRunner.RunAsync(restoreAot)
        Assert.True(restoreResult.ExitCode == 0, "AOT restore failed:\n${restoreResult.StdoutUtf8}\n${restoreResult.StderrUtf8}")

        let ilcOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        ilcOptions.WorkingDirectory = root
        ilcOptions.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        ilcOptions.Arguments.Add("msbuild")
        ilcOptions.Arguments.Add(fixture)
        ilcOptions.Arguments.Add("-t:IlcCompile")
        ilcOptions.Arguments.Add("-nr:false")
        ilcOptions.Arguments.Add("--nologo")
        ilcOptions.Arguments.Add("-p:Configuration=Release")
        ilcOptions.Arguments.Add("-p:RuntimeIdentifier=$rid")
        ilcOptions.Arguments.Add("-p:PublishAot=true")
        ilcOptions.Arguments.Add("-p:SelfContained=true")
        ilcOptions.Arguments.Add("-p:IlcUseEnvironmentalTools=true")
        ilcOptions.Arguments.Add("-p:UseArtifactsOutput=true")
        ilcOptions.Arguments.Add("-p:ArtifactsPath=$aotArtifacts")

        let ilcResult = await ChildProcessRunner.RunAsync(ilcOptions)
        let ilcCombined = ilcResult.StdoutUtf8 + "\n" + ilcResult.StderrUtf8
        Assert.NotEqual(0, ilcResult.ExitCode)
        Assert.Contains("IL2026", ilcCombined, StringComparison.Ordinal)
        Assert.Contains("IL3050", ilcCombined, StringComparison.Ordinal)
    }

    @Fact
    public async func GoChanProbe_PublishesAndRunsCleanlyUnderNativeAot() Task {
        let root = RepoPaths.FindRepoRoot()
        let fixture = Path.Combine(
            root,
            "spikes",
            "S1-transport",
            "Fixtures",
            "GoChanProbeFixture",
            "GoChanProbeFixture.gsproj"
        )
        let rid = RepoPaths.GetCurrentPortableRid()
        using let temp = TestTempDirectory("probe-gochan")
        let artifactsDir = temp.ChildPath("aot")
        let outDir = Path.Combine(artifactsDir, "out")

        let pubOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        pubOptions.WorkingDirectory = root
        pubOptions.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        pubOptions.Arguments.Add("publish")
        pubOptions.Arguments.Add(fixture)
        pubOptions.Arguments.Add("-c")
        pubOptions.Arguments.Add("Release")
        pubOptions.Arguments.Add("-r")
        pubOptions.Arguments.Add(rid)
        pubOptions.Arguments.Add("-nr:false")
        pubOptions.Arguments.Add("--nologo")
        pubOptions.Arguments.Add("-p:PublishAot=true")
        pubOptions.Arguments.Add("-p:GalaxyBuildRid=$rid")
        pubOptions.Arguments.Add("-p:UseArtifactsOutput=true")
        pubOptions.Arguments.Add("-p:ArtifactsPath=$artifactsDir")
        pubOptions.Arguments.Add("-o")
        pubOptions.Arguments.Add(outDir)

        let pubResult = await ChildProcessRunner.RunAsync(pubOptions)
        let pubCombined = pubResult.StdoutUtf8 + "\n" + pubResult.StderrUtf8
        Assert.True(pubResult.ExitCode == 0, "GoChanProbeFixture AOT publish failed:\n$pubCombined")
        let ilRegex = Regex("\\bIL[23][0-9]{3}\\b", RegexOptions.CultureInvariant)
        Assert.False(ilRegex.IsMatch(pubCombined), "Unexpected IL trim/AOT warning:\n$pubCombined")

        let exeName = if OperatingSystem.IsWindows() {
            "GoChanProbeFixture.exe"
        } else {
            "GoChanProbeFixture"
        }
        let exePath = Path.Combine(outDir, exeName)
        Assert.True(File.Exists(exePath), "Expected NativeAOT executable at '$exePath'.")

        let runResult = await ChildProcessRunner.RunAsync(ChildProcessOptions(exePath))
        Assert.Equal(0, runResult.ExitCode)
        Assert.Contains("SUM=30", runResult.StdoutUtf8, StringComparison.Ordinal)
    }
}
