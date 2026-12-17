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
        let error = root.GetProperty("api").GetProperty("definitions").GetProperty("JsonRpcError")
        Assert.Equal(
            []string{"type", "data", "ephemeral", "agentId", "id", "timestamp", "parentId", "checkpoint"},
            envelope.GetProperty("properties").EnumerateObject().Select(p -> p.Name).ToArray()
        )
        Assert.Equal([]string{"code", "message", "data"}, error.GetProperty("properties").EnumerateObject().Select(p -> p.Name).ToArray())
    }

    @Fact
    public func RemoteIsLintedButNeverBundledOrHashed() {
        using let fixture = SchemaFixture()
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
        let output = Path.Combine(fixture.Dir, "out")
        let source = Path.Combine(fixture.Dir, "session-events.schema.json")
        let bundle = Path.Combine(output, "bundle.json")
        let draft = "\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\""
        File.WriteAllText(source, "{$draft,\r\n\"definitions\": {\"b\":true,\"a\":false}}\r\n")
        Assert.Empty(SchemaBundle.Generate(fixture.Dir, "1.0.0", output))
        let first = File.ReadAllBytes(bundle)
        File.WriteAllText(source, "{$draft,\"definitions\":{\"b\":true,\"a\":false}}")
        Assert.Empty(SchemaBundle.Generate(fixture.Dir, "1.0.0", output))
        Assert.Equal(first, File.ReadAllBytes(bundle))
        Assert.Empty(SchemaBundle.Generate(fixture.Dir, "1.0.1", output))
        Assert.NotEqual(Digest(first), Digest(File.ReadAllBytes(bundle)))
        File.WriteAllText(source, "{$draft,\"definitions\":{\"a\":false,\"b\":true}}")
        Assert.Empty(SchemaBundle.Generate(fixture.Dir, "1.0.0", output))
        Assert.NotEqual(Digest(first), Digest(File.ReadAllBytes(bundle)))
        Assert.DoesNotContain("\r", File.ReadAllText(Path.Combine(output, "ContractInfo.g.gs")), StringComparison.Ordinal)
    }

    @Fact
    public async func CleanReleaseBuildsHaveIdenticalAssembliesAndEmbeddedBundles() Task {
        using let temp = TestTempDirectory("contract-builds")
        let artifacts = temp.ChildPath("artifacts")
        let first = await BuildAsync(artifacts)
        Directory.Delete(artifacts, true)
        let second = await BuildAsync(artifacts)
        Assert.Equal(first, second)
        Assert.Equal(Extract(Assembly.Load(first), "bundle.json"), Extract(Assembly.Load(second), "bundle.json"))
    }

    private async func BuildAsync(artifacts string) Task[[]uint8] {
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = RepoPaths.FindRepoRoot()
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.AddRange([]string{
            "build", "src/Galaxy.Contracts/Galaxy.Contracts.gsproj", "-c", "Release", "-nr:false",
            "-p:ContinuousIntegrationBuild=true", "--artifacts-path", artifacts, "--nologo"
        })
        let result = await ChildProcessRunner.RunAsync(options)
        Assert.True(result.ExitCode == 0, "Build failed:\n${result.StdoutUtf8}\n${result.StderrUtf8}")
        let path = Assert.Single(Directory.GetFiles(Path.Combine(artifacts, "bin"), "Galaxy.Contracts.dll", SearchOption.AllDirectories))
        return File.ReadAllBytes(path)
    }
}
