package Galaxy.SchemaGen.Tests

import Galaxy.Base
import Galaxy.Contracts
import Galaxy.Testing.Common
import Galaxy.Tools.SchemaGen
import System
import System.IO
import System.Linq
import System.Reflection
import System.Security.Cryptography
import System.Text
import System.Text.Json
import System.Threading.Tasks
import Xunit

public class BundleTests {
    @Fact
    public func EmbeddedDocumentsMatchOrderedBundleAndGeneratedConstants() {
        let assembly = typeof(ContractInfo).Assembly
        Assert.DoesNotContain(assembly.GetReferencedAssemblies(), name -> name.Name == "Galaxy.SchemaGen")
        Assert.Equal(4, assembly.GetManifestResourceNames().Length)
        let bytes = Extract(assembly, "bundle.json")
        Assert.Equal(bytes, ContractSchemaBundle.GetBundleBytes())
        Assert.Equal(Digest(bytes), ContractInfo.ContractDigest)
        Assert.Equal(Digest(bytes), ContractSchemaBundle.BundleDigest)
        using let document = JsonDocument.Parse(Encoding.UTF8.GetString(bytes))
        let root = document.RootElement
        Assert.Equal(
            []string{"protocolVersion", "runtimeVersion", "api", "sessionEvents", "lifecycleDiagnostics"},
            root.EnumerateObject().Select(p -> p.Name).ToArray()
        )
        using let file = JsonDocument.Parse(File.ReadAllText(Path.Combine(RepoPaths.FindRepoRoot(), "schema", "protocol-version.json")))
        Assert.Equal(file.RootElement.GetProperty("version").GetInt32(), ContractInfo.ProtocolVersion)
        Assert.Equal(ContractInfo.ProtocolVersion, root.GetProperty("protocolVersion").GetInt32())
        Assert.Equal(BuildIdentity.Version, root.GetProperty("runtimeVersion").GetString())
        CheckDocument(root, "api", "api.schema.json", ContractInfo.ApiDigest, ContractSchemaBundle.ApiDigest)
        CheckDocument(root, "sessionEvents", "session-events.schema.json", ContractInfo.SessionEventsDigest, ContractSchemaBundle.SessionEventsDigest)
        CheckDocument(root, "lifecycleDiagnostics", "lifecycle-diagnostics.schema.json", ContractInfo.LifecycleDiagnosticsDigest, ContractSchemaBundle.LifecycleDiagnosticsDigest)
    }

    @Theory
    @InlineData("BundleDigest", "bundle.json")
    @InlineData("ApiDigest", "api.schema.json")
    @InlineData("SessionEventsDigest", "session-events.schema.json")
    @InlineData("LifecycleDiagnosticsDigest", "lifecycle-diagnostics.schema.json")
    public func DigestsAreReadFromLoadedAssemblyProperties(name string, resource string) {
        let bundle = typeof(ContractSchemaBundle)
        let accessor = bundle.GetProperty(name, BindingFlags.Static | BindingFlags.Public)
        Assert.NotNull(accessor)
        Assert.Equal(Digest(Extract(bundle.Assembly, resource)), accessor!!.GetValue(nil))
    }

    private func CheckDocument(root JsonElement, key string, file string, expected string, accessorDigest string) {
        let bytes = Extract(typeof(ContractInfo).Assembly, file)
        Assert.Equal(bytes, ContractSchemaBundle.GetDocumentBytes(key))
        Assert.Equal(bytes, Encoding.UTF8.GetBytes(root.GetProperty(key).GetRawText()))
        Assert.Equal(Digest(bytes), expected)
        Assert.Equal(Digest(bytes), accessorDigest)
    }

    private func Extract(assembly Assembly, name string) []uint8 {
        using let stream = assembly.GetManifestResourceStream(name)!!
        using let bytes = MemoryStream()
        stream.CopyTo(bytes)
        return bytes.ToArray()
    }

    private func Digest(bytes []uint8) string -> "sha256:" + Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant()

    @Fact
    public func EmbeddedSchemasPreserveAuthoredWirePropertyOrder() {
        using let document = JsonDocument.Parse(Encoding.UTF8.GetString(ContractSchemaBundle.GetBundleBytes()))
        let root = document.RootElement
        let envelope = root.GetProperty("sessionEvents").GetProperty("definitions").GetProperty("SessionEventEnvelope")
        let apiDefinitions = root.GetProperty("api").GetProperty("definitions")
        let error = apiDefinitions.GetProperty("JsonRpcError")
        let requestId = apiDefinitions.GetProperty("RequestId")
        Assert.Equal(
            []string{"id", "timestamp", "parentId", "type", "data", "ephemeral", "agentId", "checkpoint"},
            envelope.GetProperty("properties").EnumerateObject().Select(p -> p.Name).ToArray()
        )
        Assert.Equal(
            []string{"id", "timestamp", "parentId", "type", "data"},
            envelope.GetProperty("required").EnumerateArray().Select(v -> v.GetString()!!).ToArray()
        )
        Assert.Equal(
            []string{"string", "null"},
            envelope.GetProperty("properties").GetProperty("parentId").GetProperty("type").EnumerateArray().Select(v -> v.GetString()!!).ToArray()
        )
        Assert.Equal([]string{"code", "message", "data"}, error.GetProperty("properties").EnumerateObject().Select(p -> p.Name).ToArray())
        Assert.Equal(
            []string{"string", "number", "null"},
            requestId.GetProperty("type").EnumerateArray().Select(v -> v.GetString()!!).ToArray()
        )
    }

    @Fact
    public func UnsupportedVersionCannotProduceABundle() {
        using let fixture = SchemaFixture()
        let output = Path.Combine(fixture.Dir, "generated")
        File.WriteAllText(Path.Combine(fixture.Dir, "protocol-version.json"), "{\"version\":2}")
        fixture.Reject("SG004", "protocol-version.json#/version")
        let error = Assert.Single(SchemaBundle.Generate(fixture.Dir, BuildIdentity.Version, output))
        Assert.StartsWith("SG004 protocol-version.json#/version", error, StringComparison.Ordinal)
        Assert.False(Directory.Exists(output))
    }

    @Fact
    public func RemoteIsLintedButNeverBundledOrHashed() {
        using let fixture = SchemaFixture(preserveProductionApi: true)
        let output = Path.Combine(fixture.Dir, "generated")
        Assert.Empty(SchemaBundle.Generate(fixture.Dir, BuildIdentity.Version, output))
        let before = File.ReadAllBytes(Path.Combine(output, "bundle.json"))
        Assert.Equal(ContractSchemaBundle.GetBundleBytes(), before)
        let remote = Path.Combine(fixture.Dir, "remote.schema.json")
        File.WriteAllText(remote, "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"title\":\"External\"}")
        Assert.Empty(SchemaLint.Check(fixture.Dir))
        Assert.Empty(SchemaBundle.Generate(fixture.Dir, BuildIdentity.Version, output))
        Assert.Equal(before, File.ReadAllBytes(Path.Combine(output, "bundle.json")))
        Assert.Contains(Digest(before), File.ReadAllText(Path.Combine(output, "ContractInfo.g.gs")), StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(output, "remote.schema.json")))
    }

    @Fact
    public func CanonicalBytesIgnoreFormattingButIncludePropertyOrderAndRuntimeVersion() {
        using let fixture = SchemaFixture()
        fixture.UseMinimalApi()
        let output = Path.Combine(fixture.Dir, "out")
        let source = Path.Combine(fixture.Dir, "session-events.schema.json")
        let bundle = Path.Combine(output, "bundle.json")
        let draft = "\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\""
        let b = "\"b\":{\"type\":\"boolean\"}"
        let a = "\"a\":{\"type\":\"string\"}"
        File.WriteAllText(source, "{$draft,\r\n\"definitions\": {$b,$a}}\r\n")
        Assert.Empty(SchemaBundle.Generate(fixture.Dir, "1.0.0", output))
        let first = File.ReadAllBytes(bundle)
        File.WriteAllText(source, "{$draft,\"definitions\":{$b,$a}}")
        Assert.Empty(SchemaBundle.Generate(fixture.Dir, "1.0.0", output))
        Assert.Equal(first, File.ReadAllBytes(bundle))
        Assert.Empty(SchemaBundle.Generate(fixture.Dir, "1.0.1", output))
        Assert.NotEqual(Digest(first), Digest(File.ReadAllBytes(bundle)))
        File.WriteAllText(source, "{$draft,\"definitions\":{$a,$b}}")
        Assert.Empty(SchemaBundle.Generate(fixture.Dir, "1.0.0", output))
        Assert.NotEqual(Digest(first), Digest(File.ReadAllBytes(bundle)))
        Assert.DoesNotContain("\r", File.ReadAllText(Path.Combine(output, "ContractInfo.g.gs")), StringComparison.Ordinal)
    }

    @Fact
    public async func DesignTimeEvaluationOnlyIncludesExistingBundleFiles() Task {
        using let temp = TestTempDirectory("contract-design")
        let artifacts = temp.ChildPath("artifacts")
        await RestoreAsync(artifacts)
        let clean = await DesignTimeItemsAsync(artifacts, "true", "true")
        Assert.DoesNotContain("ContractInfo.g.gs", clean, StringComparison.Ordinal)
        Assert.DoesNotContain("bundle.json", clean, StringComparison.Ordinal)

        let contract = Path.Combine(artifacts, "obj", "Galaxy.Contracts", "release_net11.0", "contract")
        let _ = Directory.CreateDirectory(contract)
        File.WriteAllText(Path.Combine(contract, "ContractInfo.g.gs"), "")
        File.WriteAllText(Path.Combine(contract, "bundle.json"), "{}")
        let partial = await DesignTimeItemsAsync(artifacts, "false", "false")
        Assert.Contains("ContractInfo.g.gs", partial, StringComparison.Ordinal)
        Assert.Contains("bundle.json", partial, StringComparison.Ordinal)
        Assert.DoesNotContain("api.schema.json", partial, StringComparison.Ordinal)
    }

    private async func DesignTimeItemsAsync(artifacts string, designTime string, building string) Task[string] {
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = RepoPaths.FindRepoRoot()
        options.Arguments.AddRange([]string{
            "msbuild", "src/Galaxy.Contracts/Galaxy.Contracts.gsproj", "-nr:false", "-t:_GenerateContractBundle",
            "-p:ArtifactsPath=$artifacts", "-p:Configuration=Release", "-p:TargetFramework=net11.0", "-p:BuildProjectReferences=false",
            "-p:DesignTimeBuild=$designTime", "-p:BuildingProject=$building", "-getItem:Compile,EmbeddedResource"
        })
        let result = await ChildProcessRunner.RunAsync(options)
        Assert.True(result.ExitCode == 0, "Design-time evaluation failed:\n${result.StdoutUtf8}\n${result.StderrUtf8}")
        return result.StdoutUtf8
    }

    @Fact
    @Trait("Cost", "CleanBuild")
    public async func CleanReleaseBuildsHaveIdenticalAssembliesAndEmbeddedBundles() Task {
        using let temp = TestTempDirectory("contract-builds")
        let artifacts = temp.ChildPath("artifacts")
        let first = await BuildAsync(artifacts)
        Directory.Delete(artifacts, true)
        let second = await BuildAsync(artifacts)
        Assert.Equal(first, second)
        Assert.Equal(Extract(Assembly.Load(first), "bundle.json"), Extract(Assembly.Load(second), "bundle.json"))
    }

    private async func RestoreAsync(artifacts string) Task {
        let project = "src/Galaxy.Contracts/Galaxy.Contracts.gsproj"
        let host = RepoPaths.ResolveDotnetPath()
        let restore = ChildProcessOptions(host)
        restore.WorkingDirectory = RepoPaths.FindRepoRoot()
        restore.Arguments.AddRange([]string{"restore", project, "--artifacts-path", artifacts, "-nr:false"})
        let restored = await ChildProcessRunner.RunAsync(restore)
        Assert.True(restored.ExitCode == 0, "Restore failed:\n${restored.StdoutUtf8}\n${restored.StderrUtf8}")
        Assert.True(File.Exists(Path.Combine(artifacts, "obj", "Galaxy.SchemaGen", "project.assets.json")))
    }

    private async func BuildAsync(artifacts string) Task[[]uint8] {
        await RestoreAsync(artifacts)
        let project = "src/Galaxy.Contracts/Galaxy.Contracts.gsproj"
        let host = RepoPaths.ResolveDotnetPath()
        let options = ChildProcessOptions(host)
        options.WorkingDirectory = RepoPaths.FindRepoRoot()
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        // A private SDK must suffice, and a build must never attempt a nested restore.
        if Path.IsPathFullyQualified(host) && !OperatingSystem.IsWindows() {
            options.EnvironmentVariables["PATH"] = "/usr/bin:/bin"
        }
        options.EnvironmentVariables["RestoreConfigFile"] = Path.Combine(artifacts, "missing.config")
        options.Arguments.AddRange([]string{
            "build", project, "-c", "Release", "-f", "net11.0", "--no-restore", "-nr:false",
            "-p:ContinuousIntegrationBuild=true", "--artifacts-path", artifacts, "--nologo"
        })
        let result = await ChildProcessRunner.RunAsync(options)
        Assert.True(result.ExitCode == 0, "Build failed:\n${result.StdoutUtf8}\n${result.StderrUtf8}")
        let path = Assert.Single(Directory.GetFiles(Path.Combine(artifacts, "bin"), "Galaxy.Contracts.dll", SearchOption.AllDirectories))
        return File.ReadAllBytes(path)
    }
}
