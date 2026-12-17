package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Testing.Common
import System.IO
import System.Threading.Tasks
import Xunit

public class MappingFixture : IAsyncLifetime {
    private let directory TestTempDirectory = TestTempDirectory("mapping")
    private var output string = ""

    public async func InitializeAsync() Task {
        output = await FixtureTools.Build("Mapping", directory.Path)
    }

    public func Open() ManagedAssembly -> ManagedAssembly(Path.Combine(output, "Mapping.dll"))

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
    @InlineData("AfterAwait", "S01-001")
    @InlineData("InClosure", "S01-001")
    @InlineData("PlatformFact", "S18-019")
    @InlineData("PlatformTheory", "S18-019")
    public func ReferencesInExecutableTestBodiesCount(method string, id string) {
        using let assembly = fixture.Open()
        TestReferences.RequireKey(assembly, "Fixture.Evidence", method, id)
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
