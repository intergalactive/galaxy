package Galaxy.Base.Tests

import Galaxy.Base.Time
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Text
import System.Xml.Linq
import Xunit

public class NoticeAndLayoutTests {
    @Fact
    public func GalaxyBaseForwardsTheOriginalFramingTypes() {
        let forwarded = typeof(ManualTimeProvider).Assembly.GetForwardedTypes()
        Assert.Contains(typeof(Galaxy.Base.Protocol.IFrameEncoder), forwarded)
        Assert.Contains(typeof(Galaxy.Base.Protocol.Limits), forwarded)
    }

    private const ExpectedCopilotSdkMitNotice string =
        "MIT License\n\n" +
        "Copyright GitHub, Inc.\n\n" +
        "Permission is hereby granted, free of charge, to any person obtaining a copy\n" +
        "of this software and associated documentation files (the \"Software\"), to deal\n" +
        "in the Software without restriction, including without limitation the rights\n" +
        "to use, copy, modify, merge, publish, distribute, sublicense, and/or sell\n" +
        "copies of the Software, and to permit persons to whom the Software is\n" +
        "furnished to do so, subject to the following conditions:\n\n" +
        "The above copyright notice and this permission notice shall be included in all\n" +
        "copies or substantial portions of the Software.\n\n" +
        "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\n" +
        "IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\n" +
        "FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\n" +
        "AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER\n" +
        "LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,\n" +
        "OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE\n" +
        "SOFTWARE."

    @Fact
    public func NoticeFile_ContainsVerbatimCopilotSdkMitNotice() {
        let root = RepoPaths.FindRepoRoot()
        let noticePath = Path.Combine(root, "NOTICE")
        Assert.True(File.Exists(noticePath), "Expected NOTICE file at '$noticePath'.")

        let rawBytes = File.ReadAllBytes(noticePath)
        Assert.DoesNotContain(uint8(13), rawBytes)

        let text = GoldenAssert.NormalizeLineEndings(Encoding.UTF8.GetString(rawBytes))
        Assert.Contains(ExpectedCopilotSdkMitNotice, text, StringComparison.Ordinal)
    }

    @Fact
    public func RepositoryRoot_HasMitLicenseFile() {
        let root = RepoPaths.FindRepoRoot()
        let licensePath = Path.Combine(root, "LICENSE")
        Assert.True(File.Exists(licensePath), "Expected root LICENSE file at '$licensePath'.")

        let rawBytes = File.ReadAllBytes(licensePath)
        Assert.DoesNotContain(uint8(13), rawBytes)

        let text = GoldenAssert.NormalizeLineEndings(Encoding.UTF8.GetString(rawBytes))
        Assert.Contains("MIT License", text, StringComparison.Ordinal)
        Assert.Contains("Copyright (c) 2026 intergalactive", text, StringComparison.Ordinal)
        Assert.Contains("Permission is hereby granted, free of charge", text, StringComparison.Ordinal)

        let duplicates = []string{"LICENSE.md", "LICENSE.txt", "COPYING"}
        for name in duplicates {
            let fullPath = Path.Combine(root, name)
            Assert.False(File.Exists(fullPath), "Repository must not contain duplicate license file '$name'.")
        }
    }

    @Fact
    public func RequiredDirectories_Exist() {
        let root = RepoPaths.FindRepoRoot()
        let dirs = []string{"schema", "src", "test", "bench", "spikes", Path.Combine("docs", "adr")}
        for dir in dirs {
            let fullPath = Path.Combine(root, dir)
            Assert.True(Directory.Exists(fullPath), "Expected directory '$fullPath' to exist.")
        }
    }

    @Fact
    public func FindRepoRootFrom_FallsBackToSecondaryPathWhenPrimaryIsOutsideRepo() {
        let expectedRoot = RepoPaths.FindRepoRoot()
        using let outsideTemp = TestTempDirectory("repo-root-fallback")
        let insideSubdir = Path.Combine(expectedRoot, "src", "Galaxy.Base")

        let resolved = RepoPaths.FindRepoRootFrom(outsideTemp.Path, insideSubdir)
        Assert.Equal(expectedRoot, resolved)
    }

    @Fact
    public func ProductProjects_RespectOneWayLayeringRules() {
        let root = RepoPaths.FindRepoRoot()

        let baseRefs = ReadProjectReferences(Path.Combine(root, "src", "Galaxy.Base", "Galaxy.Base.gsproj"))
        Assert.Equal([]string{"Galaxy.Framing"}, baseRefs)

        let framingRefs = ReadProjectReferences(Path.Combine(root, "src", "Galaxy.Framing", "Galaxy.Framing.gsproj"))
        Assert.Empty(framingRefs)

        let coreRefs = ReadProjectReferences(Path.Combine(root, "src", "Galaxy.Runtime.Core", "Galaxy.Runtime.Core.gsproj"))
        Assert.Equal([]string{"Galaxy.Base"}, coreRefs)

        let runtimeRefs = ReadProjectReferences(Path.Combine(root, "src", "Galaxy.Runtime", "Galaxy.Runtime.gsproj"))
        Assert.Equal([]string{"Galaxy.Base", "Galaxy.Runtime.Core"}, runtimeRefs)

        let hostRefs = ReadProjectReferences(Path.Combine(root, "src", "galaxy-runtime", "galaxy-runtime.gsproj"))
        Assert.Equal([]string{"Galaxy.Runtime"}, hostRefs)

        let cliRefs = ReadProjectReferences(Path.Combine(root, "src", "Galaxy.Cli", "Galaxy.Cli.gsproj"))
        Assert.Equal([]string{"Galaxy.Base"}, cliRefs)
    }

    @Fact
    public func ProductAssemblies_DeclareIsTrimmableAndIsAotCompatibleMetadata() {
        let assemblies = []Assembly{
            typeof(ManualTimeProvider).Assembly,
            typeof(Galaxy.Base.Protocol.ContentLengthCodec).Assembly,
            typeof(RuntimeCore).Assembly,
            typeof(RuntimeHost).Assembly
        }
        for asm in assemblies {
            Assert.Equal("True", FindAssemblyMetadata(asm, "IsTrimmable"))
            Assert.Equal("True", FindAssemblyMetadata(asm, "IsAotCompatible"))
        }
    }

    private func ReadProjectReferences(projectPath string) []string {
        let doc = XDocument.Load(projectPath)
        let names = List[string]()
        for elem in doc.Descendants("ProjectReference") {
            let includeAttr = elem.Attribute("Include")
            if includeAttr != nil {
                let normalized = includeAttr.Value.Replace('\\', '/')
                names.Add(Path.GetFileNameWithoutExtension(normalized))
            }
        }
        names.Sort(StringComparer.Ordinal)
        return names.ToArray()
    }

    private func FindAssemblyMetadata(assembly Assembly, key string) string? {
        for attr in assembly.GetCustomAttributes[AssemblyMetadataAttribute]() {
            if attr.Key == key {
                return attr.Value
            }
        }
        return nil
    }
}
