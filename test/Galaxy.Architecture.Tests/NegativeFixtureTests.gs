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

    @Theory
    @InlineData("Galaxy.Runtime.Fixture")
    @InlineData("Galaxy.Runtime")
    @InlineData("galaxy-runtime")
    @InlineData("Galaxy.Tui")
    @InlineData("Galaxy.Base")
    @InlineData("galaxyd")
    public func ProductFriendIsForbiddenEvenWithCompleteAllowlist(friend string) {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        Assert.Contains("InternalsVisibleTo: $friend", errors)
        Assert.DoesNotContain("InternalsVisibleTo: Galaxy.Architecture.Tests", errors)
    }

    @Fact
    public func ExplicitImplementationsOfVisibleInterfacesRequireListing() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let errors = CoreExposure(assembly).Check(Array.Empty[string]())
        Assert.Contains("Unlisted: method Private Fixture.Explicit::Fixture.IVisible.Read():Int32", errors)
        Assert.Contains("Unlisted: method Private Fixture.Explicit::Fixture.IGeneric[int32].Write(Int32):Void", errors)
        Assert.Contains("Unlisted: method Private Fixture.Explicit::System.IDisposable.Dispose():Void", errors)
        Assert.Contains("Unlisted: method Private Fixture.Explicit::Fixture.IVisible.get_Name():String", errors)
        Assert.Contains("Unlisted: property Fixture.Explicit::Fixture.IVisible.Name():String", errors)
        Assert.Contains("Unlisted: method Private Fixture.Explicit::Fixture.IVisible.add_Changed([System.Runtime]System.Action):Void", errors)
        Assert.Contains("Unlisted: event Fixture.Explicit::Changed:[System.Runtime]System.Action", errors)
        Assert.DoesNotContain("Secret(", string.Join("\n", errors), StringComparison.Ordinal)
    }

    @Fact
    public func ListingExplicitImplementationsNeverPermitsMutators() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        Assert.Contains("ProcessGlobalMutator: method Private Fixture.Explicit::Fixture.IVisible.Change():Void", errors)
        Assert.Contains("ProcessGlobalMutator: property Fixture.Explicit::Fixture.IVisible.Name():String", errors)
        Assert.Contains("ProcessGlobalMutator: event Fixture.Explicit::Changed:[System.Runtime]System.Action", errors)
    }

    @Fact
    public func InternalImplementationsOfVisibleInterfacesRejectMutators() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        let joined = string.Join("\n", errors)

        Assert.Contains("ProcessGlobalMutator: method Public Fixture.InternalImplicit::Change():Void", errors)
        Assert.Contains("ProcessGlobalMutator: property Fixture.InternalImplicit::Name():String", errors)
        Assert.Contains("ProcessGlobalMutator: event Fixture.InternalImplicit::Changed:[System.Runtime]System.Action", errors)
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.InternalImplicit::Write(Int32):Void", errors)
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.InternalImplicit::Dispose():Void", errors)

        Assert.Contains("ProcessGlobalMutator: method Private Fixture.InternalExplicit::Fixture.IVisible.Change():Void", errors)
        Assert.Contains("ProcessGlobalMutator: property Fixture.InternalExplicit::Fixture.IVisible.Name():String", errors)
        Assert.Contains("ProcessGlobalMutator: event Fixture.InternalExplicit::Changed:[System.Runtime]System.Action", errors)
        Assert.Contains("ProcessGlobalMutator: method Private Fixture.InternalExplicit::Fixture.IGeneric[int32].Write(Int32):Void", errors)
        Assert.Contains("ProcessGlobalMutator: method Private Fixture.InternalExplicit::System.IDisposable.Dispose():Void", errors)

        Assert.Contains("ProcessGlobalMutator: method Public Fixture.InternalInherited::Change():Void", errors)
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.InternalDerivedMutator::Change():Void", errors)
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.VisibleFactory+NestedPrivateMutator::Change():Void", errors)

        Assert.DoesNotContain("Unrelated(", joined, StringComparison.Ordinal)
        Assert.DoesNotContain("InternalOnly(", joined, StringComparison.Ordinal)
        Assert.DoesNotContain("Secret(", joined, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.InternalClean", joined, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.InternalVisibleBase", joined, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted:", joined, StringComparison.Ordinal)
    }

    @Fact
    public func InternalVisibleInterfaceImplementationsAreExcludedFromAllowlist() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let unlisted = string.Join("\n", exposure.Check(Array.Empty[string]()))

        Assert.Contains("Unlisted: type Public Fixture.VisibleFactory", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.InternalClean", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.InternalVisibleBase", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: type NotPublic Fixture.InternalImplicit", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: method Public Fixture.InternalImplicit", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: type NotPublic Fixture.InternalExplicit", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: method Private Fixture.InternalExplicit", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: type NotPublic Fixture.InternalInherited", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: type NotPublic Fixture.InternalDerivedMutator", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: type NestedPrivate Fixture.VisibleFactory+NestedPrivateMutator", unlisted, StringComparison.Ordinal)
    }

    @Fact
    public func RemovedSurfaceMustLeaveTheAllowlist() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let allowed = exposure.Entries.Append("type Public Fixture.Removed").ToArray()
        Assert.Contains("Stale: type Public Fixture.Removed", exposure.Check(allowed))
    }
}
