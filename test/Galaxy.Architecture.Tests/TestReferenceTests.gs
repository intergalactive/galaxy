package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Testing.Common
import System
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Threading.Tasks
import Xunit

public class MappingFixture : IAsyncLifetime {
    private let directory TestTempDirectory = TestTempDirectory("mapping")
    private var output string = ""

    public async func InitializeAsync() Task {
        output = await FixtureTools.Build("Mapping", directory.Path)
    }

    public func Open() ManagedAssembly -> ManagedAssembly(Path.Combine(output, "Mapping.dll"))

    public func OpenWithBranchPastKey() ManagedAssembly {
        using let original = Open()
        let reader = original.Metadata
        let owner = reader.TypeDefinitions.Single(h -> original.TypeName(reader.GetTypeDefinition(h)) == "Fixture.Evidence")
        let method = reader.GetTypeDefinition(owner).GetMethods().Select(h -> reader.GetMethodDefinition(h))
            .Single(m -> reader.GetString(m.Name) == "BranchFixture")
        let rva = method.RelativeVirtualAddress
        let body = original.Image.GetMethodBody(rva)
        var il = body.GetILReader()
        let section = original.Image.PEHeaders.SectionHeaders[original.Image.PEHeaders.GetContainingSectionIndex(rva)]
        let start = section.PointerToRawData + rva - section.VirtualAddress + body.Size - il.Length
        let image = File.ReadAllBytes(original.FilePath)
        // Replace ldnull/call before the key with a short branch to ret and nops.
        Assert.Equal(byte(0x14), il.ReadByte())
        Assert.Equal(byte(0x28), il.ReadByte())
        il.Offset = 6
        Assert.Equal(byte(0x72), il.ReadByte())
        let ret = il.Length - 1
        Assert.Equal(byte(0x2a), image[start + ret])
        Assert.InRange(ret - 2, 0, 127)
        Array.Clear(image, start, 6)
        image[start] = byte(0x2b)
        image[start + 1] = byte(ret - 2)
        let patched = Path.Combine(directory.Path, "Mapping-branch.dll")
        File.WriteAllBytes(patched, image)
        return ManagedAssembly(patched)
    }

    public func DisposeAsync() Task {
        directory.Dispose()
        return Task.CompletedTask
    }
}

public class TestReferenceTests : IClassFixture[MappingFixture] {
    private let fixture MappingFixture

    public init(fixture MappingFixture) {
        this.fixture = fixture
    }

    @Theory
    @InlineData("Guarded", "S18-019")
    @InlineData("AfterAwait", "S18-019")
    @InlineData("BranchFixture", "S18-019")
    @InlineData("NestedFinallyCompletes", "S18-019")
    @InlineData("NestedFinallyCompletes", "S01-001")
    @InlineData("PlatformFact", "S18-019")
    @InlineData("PlatformTheory", "S18-019")
    public func ReferencesInExecutableTestBodiesCount(method string, id string) {
        using let assembly = fixture.Open()
        TestReferences.RequireKey(assembly, "Fixture.Evidence", method, id)
    }

    @Theory
    @InlineData("AfterAwait", "S01-001")
    @InlineData("InvokedClosure", "S01-001")
    @InlineData("UninvokedClosure", "S18-019")
    public func DelegateBodiesDoNotProvideEvidence(method string, id string) {
        using let assembly = fixture.Open()
        let error = Assert.Throws[InvalidDataException](() -> TestReferences.RequireKey(assembly, "Fixture.Evidence", method, id))
        Assert.Contains("does not load $id", error.Message, StringComparison.Ordinal)
    }

    @Fact
    public func UnconditionalBranchMakesSkippedKeyLoadUnreachable() {
        using let assembly = fixture.OpenWithBranchPastKey()
        let error = Assert.Throws[InvalidDataException](() ->
            TestReferences.RequireKey(assembly, "Fixture.Evidence", "BranchFixture", "S18-019"))
        Assert.Contains("does not load S18-019", error.Message, StringComparison.Ordinal)
    }

    @Fact
    public func LeaveCannotReachTargetWithoutEndfinally() {
        using let assembly = fixture.Open()
        let error = Assert.Throws[InvalidDataException](() ->
            TestReferences.RequireKey(assembly, "Fixture.Evidence", "ThrowingFinallyBlocksTarget", "S18-019"))
        Assert.Contains("does not load S18-019", error.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("Evidence", "Skipped")
    @InlineData("Evidence", "SkippedOnAllPlatforms")
    @InlineData("Hidden", "Test")
    @InlineData("Hidden+Nested", "Test")
    @InlineData("Incomplete", "Test")
    public func StaticSkipAndUndiscoverableClassesDoNotCount(owner string, method string) {
        using let assembly = fixture.Open()
        let _ = Assert.Throws[InvalidDataException](() -> TestReferences.RequireKey(assembly, "Fixture.$owner", method, "S18-019"))
    }
}
