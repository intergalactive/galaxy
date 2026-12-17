package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Testing.Common
import System
import System.IO
import System.Linq
import System.Threading.Tasks
import Xunit

public class InvalidGraph : IAsyncLifetime {
    private let directory TestTempDirectory = TestTempDirectory("invalid-graph")
    private var output string = ""

    public async func InitializeAsync() Task {
        output = await FixtureTools.Build("Runtime", directory.Path)
    }

    public func Open(name string) ManagedAssembly -> ManagedAssembly(Path.Combine(output, "$name.dll"))

    public func DisposeAsync() Task {
        directory.Dispose()
        return Task.CompletedTask
    }
}

public class NegativeFixtureTests : IClassFixture[InvalidGraph] {
    private let graph InvalidGraph

    public init(graph InvalidGraph) {
        this.graph = graph
    }

    @Theory
    @InlineData("Galaxy.Runtime.Core", "R1: Galaxy.Runtime.Core -> Galaxy.Runtime.Fixture")
    @InlineData("Galaxy.Base", "R2: Galaxy.Base -> Galaxy.Runtime.Core")
    @InlineData("Galaxy.Runtime", "R7: Galaxy.Runtime -> galaxy")
    public func ForbiddenCompiledReferenceIsReported(source string, expected string) {
        using let assembly = graph.Open(source)
        Assert.Contains(expected, LayeringRules.Check(assembly))
    }

    @Fact
    public func UnlistedTypesPropertiesAndOverloadsAreReported() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let errors = string.Join("\n", CoreExposure(assembly).Check(Array.Empty[string]()))
        Assert.Contains("Unlisted: type Public Fixture.Leaked", errors, StringComparison.Ordinal)
        Assert.Contains("Unlisted: property Fixture.Leaked::Feature()", errors, StringComparison.Ordinal)
        Assert.Contains("Unlisted: method Public Fixture.Leaked::Mutate():Void", errors, StringComparison.Ordinal)
        Assert.Contains("Unlisted: method Public Fixture.Leaked::Mutate(Int32):Void", errors, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.Hidden", errors, StringComparison.Ordinal)
    }

    @Fact
    public func ListingMutatorMemberAndNestedTypeDoesNotPermitExposure() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let errors = string.Join("\n", exposure.Check(exposure.Entries.ToArray()))
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.Leaked::Mutate():Void", errors, StringComparison.Ordinal)
        Assert.Contains("ProcessGlobalMutator: type NestedFamily Fixture.Leaked+Nested", errors, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted:", errors, StringComparison.Ordinal)
    }

    @Fact
    public func InternalsVisibleToLeafIsForbiddenEvenWithCompleteAllowlist() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        Assert.Contains("InternalsVisibleTo: Galaxy.Runtime.Fixture", exposure.Check(exposure.Entries.ToArray()))
    }

    @Fact
    public func RemovedSurfaceMustLeaveTheAllowlist() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let allowed = exposure.Entries.Append("type Public Fixture.Removed").ToArray()
        Assert.Contains("Stale: type Public Fixture.Removed", exposure.Check(allowed))
    }
}
