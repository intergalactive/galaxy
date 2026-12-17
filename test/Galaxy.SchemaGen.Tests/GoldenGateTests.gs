package Galaxy.SchemaGen.Tests

import Galaxy.Testing.Common
import Galaxy.Tools.SchemaGen
import System
import System.IO
import System.Text
import System.Text.Json.Nodes
import System.Threading.Tasks
import Xunit

public class GoldenGateTests {
    @Fact
    public func CommittedRepositoryGoldensMatchGeneratorByteForByte() {
        let root = RepoPaths.FindRepoRoot()
        let schemaDir = Path.Combine(root, "schema")
        let goldenDir = Path.Combine(root, "src", "Galaxy.Contracts", "Generated")

        let errors = GoldenGate.Check(schemaDir, goldenDir)
        Assert.Empty(errors)

        // Every committed golden file must use LF line endings without UTF-8 BOM.
        let files = Directory.GetFiles(goldenDir, "*.g.gs")
        Assert.NotEmpty(files)
        for file in files {
            let bytes = File.ReadAllBytes(file)
            Assert.DoesNotContain(uint8(13), bytes)
            Assert.False(bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF)
        }
    }

    @Fact
    public func TamperingMissingOrExtraGoldenFileCausesCheckToFail() {
        using let temp = TestTempDirectory("golden-tamper")
        let schemaDir = Path.Combine(RepoPaths.FindRepoRoot(), "schema")
        let goldenDir = temp.ChildPath("golden")

        Assert.Empty(GoldenGate.Update(schemaDir, goldenDir))
        Assert.Empty(GoldenGate.Check(schemaDir, goldenDir))

        // 1. Modify a generated file without updating golden -> fails with filename & line detail.
        let rpcTypes = Path.Combine(goldenDir, "RpcTypes.g.gs")
        let original = File.ReadAllBytes(rpcTypes)
        File.AppendAllText(rpcTypes, "// tampered\n")
        let tamperErrors = GoldenGate.Check(schemaDir, goldenDir)
        let tamperMsg = Assert.Single(tamperErrors)
        Assert.Contains("RpcTypes.g.gs", tamperMsg, StringComparison.Ordinal)
        Assert.Contains("GOLDEN mismatch", tamperMsg, StringComparison.Ordinal)

        // 2. CRLF line endings -> fails with line-ending mismatch.
        let crlfText = Encoding.UTF8.GetString(original).Replace("\n", "\r\n")
        File.WriteAllText(rpcTypes, crlfText, UTF8Encoding(false))
        let crlfErrors = GoldenGate.Check(schemaDir, goldenDir)
        Assert.Contains("line endings differ", Assert.Single(crlfErrors), StringComparison.Ordinal)

        // Restore valid file.
        File.WriteAllBytes(rpcTypes, original)
        Assert.Empty(GoldenGate.Check(schemaDir, goldenDir))

        // 3. Missing file -> fails.
        File.Delete(rpcTypes)
        let missingErrors = GoldenGate.Check(schemaDir, goldenDir)
        Assert.Contains("GOLDEN missing 'RpcTypes.g.gs'", Assert.Single(missingErrors), StringComparison.Ordinal)

        // Restore and add unexpected extra file -> fails.
        File.WriteAllBytes(rpcTypes, original)
        let stray = Path.Combine(goldenDir, "Stale.g.gs")
        File.WriteAllText(stray, "// stale\n")
        let extraErrors = GoldenGate.Check(schemaDir, goldenDir)
        Assert.Contains("GOLDEN unexpected 'Stale.g.gs'", Assert.Single(extraErrors), StringComparison.Ordinal)

        // Update removes stale .g.gs and restores clean state.
        Assert.Empty(GoldenGate.Update(schemaDir, goldenDir))
        Assert.False(File.Exists(stray))
        Assert.Empty(GoldenGate.Check(schemaDir, goldenDir))
    }

    @Fact
    public func SchemaChangeWithoutGoldenUpdateFailsUntilUpdated() {
        using let fixture = SchemaFixture()
        using let temp = TestTempDirectory("golden-drift")
        let goldenDir = temp.ChildPath("golden")

        Assert.Empty(GoldenGate.Update(fixture.Dir, goldenDir))
        Assert.Empty(GoldenGate.Check(fixture.Dir, goldenDir))

        // Add a new method to candidate schema without updating golden copy.
        let _ = fixture.Leaf("server", "ping", "ping", "stable", "core")
        fixture.Save()

        let driftErrors = GoldenGate.Check(fixture.Dir, goldenDir)
        Assert.NotEmpty(driftErrors)

        Assert.Empty(GoldenGate.Update(fixture.Dir, goldenDir))
        Assert.Empty(GoldenGate.Check(fixture.Dir, goldenDir))
    }

    @Fact
    public async func RegeneratingTwiceViaCliIsByteIdentical() Task {
        using let temp = TestTempDirectory("golden-cli")
        let first = temp.ChildPath("first")
        let second = temp.ChildPath("second")
        let root = RepoPaths.FindRepoRoot()
        let cli = typeof(GoldenGate).Assembly.Location
        let host = RepoPaths.ResolveDotnetPath()

        for dir in []string{first, second} {
            let upd = await RunCli(host, root, []string{cli, "golden", "--update", "--schema-dir", "schema", "--golden-dir", dir})
            Assert.Equal(0, upd.ExitCode)
            let chk = await RunCli(host, root, []string{cli, "golden", "--check", "--schema-dir", "schema", "--golden-dir", dir})
            Assert.Equal(0, chk.ExitCode)
        }

        let firstFiles = Directory.GetFiles(first, "*.g.gs")
        let secondFiles = Directory.GetFiles(second, "*.g.gs")
        Assert.NotEmpty(firstFiles)
        Assert.Equal(firstFiles.Length, secondFiles.Length)
        for file in firstFiles {
            let name = Path.GetFileName(file)
            Assert.Equal(File.ReadAllBytes(file), File.ReadAllBytes(Path.Combine(second, name)))
        }

        // Repository default golden --check passes via CLI with zero extra flags.
        let repoCheck = await RunCli(host, root, []string{cli, "golden", "--check"})
        Assert.Equal(0, repoCheck.ExitCode)
    }

    private async func RunCli(host string, workDir string, args []string) Task[ChildProcessResult] {
        let options = ChildProcessOptions(host)
        options.WorkingDirectory = workDir
        options.Arguments.AddRange(args)
        options.Timeout = TimeSpan.FromMinutes(2)
        return await ChildProcessRunner.RunAsync(options)
    }
}
