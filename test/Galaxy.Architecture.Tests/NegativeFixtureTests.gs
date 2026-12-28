package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Base
import Galaxy.Base.Strings
import Galaxy.Testing.Common
import Galaxy.Tools.StringCatalog
import System
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Emit
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.Loader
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

    @Fact
    @Trait("CiScope", "PrPortable")
    public func RuntimeReferenceToAHostCallbackDelegateFailsTheGuard() {
        using let assembly = graph.Open("Galaxy.Runtime")
        Assert.Contains("Galaxy.Runtime references host type Galaxy.Sdk.Hosting.PromptCallback in Galaxy.Sdk",
            HostCallbackGuard.Check(assembly))
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func ExplicitConfigurationRejectsAmbientReadsAndDelegateLoads() {
        using let assembly = graph.Open("Galaxy.Runtime")
        let violations = ExplicitConfigurationGuard.Check(assembly)
        let report = string.Join("\n", violations)
        Assert.Equal(8, violations.Length)
        Assert.Contains("::Read accesses System.Environment::GetEnvironmentVariable", report, StringComparison.Ordinal)
        Assert.Contains("::Capture accesses System.Environment::GetEnvironmentVariable", report, StringComparison.Ordinal)
        Assert.Contains("accesses System.Environment::GetEnvironmentVariables", report, StringComparison.Ordinal)
        Assert.Contains("::Mutate accesses System.Environment::SetEnvironmentVariable", report, StringComparison.Ordinal)
        Assert.Contains("::ReadNativeEnvironment imports libc::getenv", report, StringComparison.Ordinal)
        Assert.Contains("::Profile accesses System.Environment::GetFolderPath", report, StringComparison.Ordinal)
        Assert.Contains("::Flag accesses System.Diagnostics.ProcessStartInfo::get_Environment", report, StringComparison.Ordinal)
        Assert.Contains("::LegacyFlag accesses System.Diagnostics.ProcessStartInfo::get_EnvironmentVariables", report, StringComparison.Ordinal)

        using let foundation = graph.Open("Galaxy.Base")
        let foundationViolations = ExplicitConfigurationGuard.Check(foundation)
        let foundationReport = string.Join("\n", foundationViolations)
        Assert.Equal(2, foundationViolations.Length)
        Assert.Contains("::ReadAmbientFlag accesses Galaxy.Base.Processes.ContainmentLaunch::EnvironmentForSpawn",
                        foundationReport, StringComparison.Ordinal)
        Assert.Contains("::TriggerRedactionRefresh accesses System.Environment::GetEnvironmentVariable",
                        foundationReport, StringComparison.Ordinal)
    }

    private func CatalogLint() LiteralLint {
        let path = Path.Combine(RepoPaths.FindRepoRoot(), "strings")
        let index = CatalogIndex.Read(File.ReadAllText(Path.Combine(path, "strings.index.json")))
        return LiteralLint(index, InterfaceStrings.Entries, File.ReadLines(Path.Combine(path, "literal-lint-allowlist.txt")))
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func StructuralIdentifiersAndEditorialExamplesAreNotCatalogMessages() {
        using let assembly = graph.Open("galaxy")
        CatalogLint().Check(assembly)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func CoreSeamExceptionDoesNotExemptFeatureLeaves() {
        using let assembly = graph.Open("Galaxy.Runtime.Fixture")
        let error = Assert.Throws[InvalidDataException](() -> CatalogLint().Check(assembly))
        Assert.Contains("Autopilot", error.Message, StringComparison.Ordinal)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func CompiledProductCannotEmbedCatalogLiteral() {
        using let assembly = graph.Open("Galaxy.Runtime")
        let lint = CatalogLint()
        let error = Assert.Throws[InvalidDataException](() -> lint.Check(assembly))
        Assert.Contains("Galaxy.Runtime: catalog literal", error.Message, StringComparison.Ordinal)
        Assert.Contains("interrupted.", error.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("Galaxy.Runtime.Core", "R1: Galaxy.Runtime.Core -> Galaxy.Runtime.Fixture")
    @InlineData("Galaxy.Base", "R2: Galaxy.Base -> Galaxy.Runtime.Core")
    @InlineData("Galaxy.Runtime", "R7: Galaxy.Runtime -> galaxy")
    @Trait("CiScope", "PrPortable")
    public func ForbiddenCompiledReferenceIsReported(source string, expected string) {
        using let assembly = graph.Open(source)
        Assert.Contains(expected, LayeringRules.Check(assembly))
    }

    @Fact
    @Trait("CiScope", "PrPortable")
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
    @Trait("CiScope", "PrPortable")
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
    @Trait("CiScope", "PrPortable")
    public func ProductFriendIsForbiddenEvenWithCompleteAllowlist(friend string) {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        Assert.Contains("InternalsVisibleTo: $friend", errors)
        Assert.DoesNotContain("InternalsVisibleTo: Galaxy.Architecture.Tests", errors)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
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
    @Trait("CiScope", "PrPortable")
    public func ListingExplicitImplementationsNeverPermitsMutators() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        Assert.Contains("ProcessGlobalMutator: method Private Fixture.Explicit::Fixture.IVisible.Change():Void", errors)
        Assert.Contains("ProcessGlobalMutator: property Fixture.Explicit::Fixture.IVisible.Name():String", errors)
        Assert.Contains("ProcessGlobalMutator: event Fixture.Explicit::Changed:[System.Runtime]System.Action", errors)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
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
    @Trait("CiScope", "PrPortable")
    public func InheritedInterfaceMethodExposesItsDeclaringType() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        Assert.Contains("ProcessGlobalMutator: type NotPublic Fixture.InternalMutatorBase : [System.Runtime]System.Object", errors)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func InheritedExplicitImplementationDoesNotExposeUnrelatedOverride() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        Assert.Contains("ProcessGlobalMutator: method Private Fixture.InternalExplicit::Fixture.IVisible.Change():Void", errors)
        Assert.DoesNotContain("ProcessGlobalMutator: method Public Fixture.InternalUnrelatedOverride::Change():Void", errors)
        Assert.DoesNotContain("ProcessGlobalMutator: method Public Fixture.InternalClosedOverride::Write(Int32):Void", errors)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func InheritedMethodImplFollowsOnlyTheMappedVirtualSlot() {
        using let temp = TestTempDirectory("methodimpl-interface")
        let path = temp.ChildPath("Synthetic.Core.dll")
        let builder = PersistedAssemblyBuilder(AssemblyName("Synthetic.Core"), typeof(Object).Assembly)
        let module = builder.DefineDynamicModule("Synthetic.Core.dll")
        let contract = module.DefineType("Fixture.IChange", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract)
        let change = contract.DefineMethod(
            "Change", MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.Abstract | MethodAttributes.NewSlot,
            typeof(Void), Type.EmptyTypes
        )
        let _ = contract.CreateType()

        let hiddenBase = module.DefineType("Fixture.HiddenBase", TypeAttributes.NotPublic)
        hiddenBase.AddInterfaceImplementation(contract)
        let body = hiddenBase.DefineMethod(
            "Apply", MethodAttributes.Family | MethodAttributes.Virtual | MethodAttributes.NewSlot, typeof(Void), Type.EmptyTypes
        )
        body.GetILGenerator().Emit(OpCodes.Ret)
        hiddenBase.DefineMethodOverride(body, change)
        let _ = hiddenBase.CreateType()

        let derived = module.DefineType("Fixture.HiddenDerived", TypeAttributes.NotPublic, hiddenBase)
        let _ = DefineMutator(derived, "Apply", MethodAttributes.Family | MethodAttributes.Virtual)
        let _ = derived.CreateType()
        let renamed = module.DefineType("Fixture.HiddenRenamed", TypeAttributes.NotPublic, hiddenBase)
        let redirect = DefineMutator(renamed, "Redirect", MethodAttributes.Family | MethodAttributes.Virtual | MethodAttributes.NewSlot)
        renamed.DefineMethodOverride(redirect, body)
        let _ = renamed.CreateType()
        let shadow = module.DefineType("Fixture.HiddenShadow", TypeAttributes.NotPublic, hiddenBase)
        let _ = DefineMutator(shadow, "Apply", MethodAttributes.Family | MethodAttributes.Virtual | MethodAttributes.NewSlot)
        let _ = shadow.CreateType()
        builder.Save(path)

        using let assembly = ManagedAssembly(path)
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        Assert.Contains("ProcessGlobalMutator: method Family Fixture.HiddenDerived::Apply():Void", errors)
        Assert.Contains("ProcessGlobalMutator: method Family Fixture.HiddenRenamed::Redirect():Void", errors)
        Assert.DoesNotContain("ProcessGlobalMutator: method Family Fixture.HiddenShadow::Apply():Void", errors)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func InheritedImplicitInterfaceSlotExposesRenamedOverrideOnlyOnImplementingBranch() {
        using let temp = TestTempDirectory("methodimpl-implicit")
        let path = temp.ChildPath("Synthetic.Core.dll")
        let builder = PersistedAssemblyBuilder(AssemblyName("Synthetic.Core"), typeof(Object).Assembly)
        let module = builder.DefineDynamicModule("Synthetic.Core.dll")
        let newSlot = MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot
        let hidden = module.DefineType("Fixture.Hidden", TypeAttributes.NotPublic)
        let dispose = hidden.DefineMethod("Dispose", newSlot, typeof(Void), Type.EmptyTypes)
        dispose.GetILGenerator().Emit(OpCodes.Ret)
        let _ = hidden.CreateType()
        let implementation = module.DefineType("Fixture.Implementation", TypeAttributes.NotPublic, hidden)
        implementation.AddInterfaceImplementation(typeof(IDisposable))
        let _ = implementation.CreateType()

        let derived = module.DefineType("Fixture.Derived", TypeAttributes.NotPublic, implementation)
        derived.DefineMethodOverride(DefineMutator(derived, "Release", newSlot), dispose)
        let _ = derived.CreateType()
        let sibling = module.DefineType("Fixture.Sibling", TypeAttributes.NotPublic, hidden)
        sibling.DefineMethodOverride(DefineMutator(sibling, "Release", newSlot), dispose)
        let _ = sibling.CreateType()
        builder.Save(path)

        using let assembly = ManagedAssembly(path)
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.Derived::Release():Void", errors)
        Assert.DoesNotContain("ProcessGlobalMutator: method Public Fixture.Sibling::Release():Void", errors)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func HiddenBaseMethodImplExposesImplicitAndRenamedOverridesOfItsNewSlot() {
        using let temp = TestTempDirectory("methodimpl-inherited-base")
        let path = temp.ChildPath("Synthetic.Core.dll")
        let builder = PersistedAssemblyBuilder(AssemblyName("Synthetic.Core"), typeof(Object).Assembly)
        let module = builder.DefineDynamicModule("Synthetic.Core.dll")
        let newSlot = MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot
        let visible = module.DefineType("Fixture.Visible", TypeAttributes.Public)
        let act = visible.DefineMethod("Act", newSlot, typeof(Void), Type.EmptyTypes)
        act.GetILGenerator().Emit(OpCodes.Ret)
        let _ = visible.CreateType()

        let hidden = module.DefineType("Fixture.Hidden`1", TypeAttributes.NotPublic, visible)
        let _ = hidden.DefineGenericParameters("T")
        let mapped = hidden.DefineMethod("Apply", newSlot, typeof(Void), Type.EmptyTypes)
        mapped.GetILGenerator().Emit(OpCodes.Ret)
        hidden.DefineMethodOverride(mapped, act)
        let _ = hidden.CreateType()

        let closed = hidden.MakeGenericType(typeof(int32))
        let derived = module.DefineType("Fixture.Derived", TypeAttributes.NotPublic, closed)
        let _ = DefineMutator(derived, "Apply", MethodAttributes.Public | MethodAttributes.Virtual)
        let _ = derived.CreateType()
        let renamed = module.DefineType("Fixture.Renamed", TypeAttributes.NotPublic, closed)
        let redirect = DefineMutator(renamed, "Redirect", newSlot)
        // A declaration on Hidden<int> is encoded as a MemberRef, not a MethodDef.
        renamed.DefineMethodOverride(redirect, TypeBuilder.GetMethod(closed, mapped))
        let _ = renamed.CreateType()
        let leaf = module.DefineType("Fixture.Leaf", TypeAttributes.NotPublic, renamed)
        let _ = DefineMutator(leaf, "Redirect", MethodAttributes.Public | MethodAttributes.Virtual)
        let _ = leaf.CreateType()
        builder.Save(path)

        using let assembly = ManagedAssembly(path)
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.Derived::Apply():Void", errors)
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.Renamed::Redirect():Void", errors)
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.Leaf::Redirect():Void", errors)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func MethodImplDeclarationReferencePreservesOpenOverloadIdentity() {
        using let temp = TestTempDirectory("methodimpl-generic-declaration")
        let path = temp.ChildPath("Synthetic.Core.dll")
        let builder = PersistedAssemblyBuilder(AssemblyName("Synthetic.Core"), typeof(Object).Assembly)
        let module = builder.DefineDynamicModule("Synthetic.Core.dll")
        let newSlot = MethodAttributes.Virtual | MethodAttributes.NewSlot
        let parent = module.DefineType("Fixture.Base`1", TypeAttributes.Public)
        let parameter = parent.DefineGenericParameters("T")[0]
        let literal = parent.DefineMethod("Apply", MethodAttributes.Assembly | newSlot, typeof(Void), []Type{typeof(int32)})
        let generic = parent.DefineMethod("Apply", MethodAttributes.Family | newSlot, typeof(Void), []Type{parameter})
        literal.GetILGenerator().Emit(OpCodes.Ret)
        generic.GetILGenerator().Emit(OpCodes.Ret)
        let _ = parent.CreateType()

        let closed = parent.MakeGenericType(typeof(int32))
        let derived = module.DefineType("Fixture.Derived", TypeAttributes.NotPublic, closed)
        let literalOverride = DefineMutator(derived, "Literal", MethodAttributes.Private | newSlot, []Type{typeof(int32)})
        let genericOverride = DefineMutator(derived, "Generic", MethodAttributes.Private | newSlot, []Type{typeof(int32)})
        derived.DefineMethodOverride(literalOverride, TypeBuilder.GetMethod(closed, literal))
        derived.DefineMethodOverride(genericOverride, TypeBuilder.GetMethod(closed, generic))
        let _ = derived.CreateType()
        builder.Save(path)

        using let assembly = ManagedAssembly(path)
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        Assert.Equal("ProcessGlobalMutator: method Private Fixture.Derived::Generic(Int32):Void", Assert.Single(errors))
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func InheritedImplicitBindingPreservesOpenGenericSlot() {
        using let temp = TestTempDirectory("implicit-closed-generic")
        let path = temp.ChildPath("Synthetic.Core.dll")
        let builder = PersistedAssemblyBuilder(AssemblyName("Synthetic.Core"), typeof(Object).Assembly)
        let module = builder.DefineDynamicModule("Synthetic.Core.dll")
        let newSlot = MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot
        let contract = module.DefineType("Fixture.IApply`1", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract)
        let contractParameter = contract.DefineGenericParameters("T")[0]
        let _ = contract.DefineMethod("Apply", newSlot | MethodAttributes.Abstract, typeof(Void), []Type{contractParameter})
        let _ = contract.CreateType()

        let parent = module.DefineType("Fixture.Base`1", TypeAttributes.NotPublic)
        let parameter = parent.DefineGenericParameters("T")[0]
        parent.AddInterfaceImplementation(contract.MakeGenericType(parameter))
        let literal = parent.DefineMethod("Apply", newSlot, typeof(Void), []Type{typeof(int32)})
        let generic = parent.DefineMethod("Apply", newSlot, typeof(Void), []Type{parameter})
        literal.GetILGenerator().Emit(OpCodes.Ret)
        generic.GetILGenerator().Emit(OpCodes.Ret)
        let _ = parent.CreateType()

        let closed = parent.MakeGenericType(typeof(int32))
        let derived = module.DefineType("Fixture.Derived", TypeAttributes.NotPublic, closed)
        derived.DefineMethodOverride(DefineMutator(derived, "Literal", newSlot, []Type{typeof(int32)}), TypeBuilder.GetMethod(closed, literal))
        derived.DefineMethodOverride(DefineMutator(derived, "Generic", newSlot, []Type{typeof(int32)}), TypeBuilder.GetMethod(closed, generic))
        let _ = derived.CreateType()
        builder.Save(path)

        using let assembly = ManagedAssembly(path)
        let exposure = CoreExposure(assembly)
        Assert.Equal("ProcessGlobalMutator: method Public Fixture.Derived::Generic(Int32):Void", Assert.Single(exposure.Check(exposure.Entries.ToArray())))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    @Trait("CiScope", "PrPortable")
    public func ImplicitBindingDistinguishesSameNamedTypesAcrossAssemblies(forwarded bool) {
        using let temp = TestTempDirectory("implicit-assembly-identity")
        let first = temp.ChildPath("Dependency.One.dll")
        let second = temp.ChildPath("Dependency.Two.dll")
        WritePayloadDependency(first, false)
        WritePayloadDependency(second, true)
        let loader = AssemblyLoadContext("ArchitectureFixture", true)
        try {
            let firstPayload = loader.LoadFromAssemblyPath(first).GetType("Shared.Payload", true)!!
            let secondAssembly = loader.LoadFromAssemblyPath(second)
            let contract = secondAssembly.GetType("Shared.IApply", true)!!
            let secondPayload = if forwarded {
                let facade = AssemblyName("Dependency.Facade")
                let stub = AssemblyBuilder.DefineDynamicAssembly(facade, AssemblyBuilderAccess.RunAndCollect)
                WritePayloadForwarder(temp.ChildPath("Dependency.Facade.dll"), facade, secondAssembly.GetName())
                stub.DefineDynamicModule("Facade").DefineType("Shared.Payload", TypeAttributes.Public).CreateType()
            } else {
                secondAssembly.GetType("Shared.Payload", true)!!
            }
            let path = temp.ChildPath("Synthetic.Core.dll")
            let builder = PersistedAssemblyBuilder(AssemblyName("Synthetic.Core"), typeof(Object).Assembly)
            let module = builder.DefineDynamicModule("Synthetic.Core.dll")
            let hidden = module.DefineType("Fixture.Hidden", TypeAttributes.NotPublic)
            hidden.AddInterfaceImplementation(contract)
            let newSlot = MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot
            let both = hidden.DefineMethod("Apply", newSlot, typeof(Void), []Type{firstPayload})
            both.GetILGenerator().Emit(OpCodes.Ret)
            let _ = DefineMutator(hidden, "Apply", newSlot, []Type{secondPayload})
            let _ = hidden.CreateType()
            builder.Save(path)

            using let assembly = ManagedAssembly(path)
            let exposure = CoreExposure(assembly)
            let owner = if forwarded { "Dependency.Facade" } else { "Dependency.Two" }
            Assert.Equal(
                "ProcessGlobalMutator: method Public Fixture.Hidden::Apply([$owner]Shared.Payload):Void",
                Assert.Single(exposure.Check(exposure.Entries.ToArray()))
            )
        } finally {
            loader.Unload()
        }
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func CoreRejectsTypeForwarders() {
        using let temp = TestTempDirectory("core-forwarder")
        let target = temp.ChildPath("Dependency.Payload.dll")
        WritePayloadDependency(target, false)
        let path = temp.ChildPath("Synthetic.Core.dll")
        WritePayloadForwarder(path, AssemblyName("Synthetic.Core"), AssemblyName.GetAssemblyName(target))

        using let assembly = ManagedAssembly(path)
        let errors = CoreExposure(assembly).Check(Array.Empty[string]())
        Assert.Equal("Core cannot forward public type: Shared.Payload", Assert.Single(errors))
    }

    private func WritePayloadDependency(path string, withContract bool) {
        let builder = PersistedAssemblyBuilder(AssemblyName(Path.GetFileNameWithoutExtension(path)), typeof(Object).Assembly)
        let module = builder.DefineDynamicModule(Path.GetFileName(path))
        let payload = module.DefineType("Shared.Payload", TypeAttributes.Public)
        let _ = payload.CreateType()
        if withContract {
            let contract = module.DefineType("Shared.IApply", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract)
            let _ = contract.DefineMethod(
                "Apply", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual | MethodAttributes.NewSlot,
                typeof(Void), []Type{payload}
            )
            let _ = contract.CreateType()
        }
        builder.Save(path)
    }

    private func WritePayloadForwarder(path string, facade AssemblyName, target AssemblyName) {
        let metadata = MetadataBuilder()
        let _ = metadata.AddModule(0, metadata.GetOrAddString(Path.GetFileName(path)), metadata.GetOrAddGuid(Guid.NewGuid()), GuidHandle(), GuidHandle())
        let _ = metadata.AddAssembly(metadata.GetOrAddString(facade.Name!!), Version(0, 0, 0, 0), StringHandle(), BlobHandle(), AssemblyFlags(0), AssemblyHashAlgorithm.None)
        let _ = metadata.AddTypeDefinition(TypeAttributes.NotPublic, StringHandle(), metadata.GetOrAddString("<Module>"), EntityHandle(),
            MetadataTokens.FieldDefinitionHandle(1), MetadataTokens.MethodDefinitionHandle(1))
        let dependency = metadata.AddAssemblyReference(metadata.GetOrAddString(target.Name!!), target.Version!!, StringHandle(), BlobHandle(), AssemblyFlags(0), BlobHandle())
        let _ = metadata.AddExportedType(TypeAttributes(0x00200000), metadata.GetOrAddString("Shared"), metadata.GetOrAddString("Payload"), EntityHandle(dependency), 0)
        let image = BlobBuilder()
        ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), BlobBuilder()).Serialize(image)
        File.WriteAllBytes(path, image.ToArray())
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func MethodImplBodyReferencePreservesOpenOverloadIdentity() {
        using let temp = TestTempDirectory("methodimpl-generic-body")
        let path = temp.ChildPath("Synthetic.Core.dll")
        let builder = PersistedAssemblyBuilder(AssemblyName("Synthetic.Core"), typeof(Object).Assembly)
        let module = builder.DefineDynamicModule("Synthetic.Core.dll")
        let newSlot = MethodAttributes.Virtual | MethodAttributes.NewSlot
        let contract = module.DefineType("Fixture.IApply`1", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract)
        let contractParameter = contract.DefineGenericParameters("T")[0]
        let _ = contract.DefineMethod(
            "Apply", MethodAttributes.Public | MethodAttributes.Abstract | newSlot, typeof(Void), []Type{contractParameter}
        )
        let _ = contract.CreateType()

        let hidden = module.DefineType("Fixture.Hidden`1", TypeAttributes.NotPublic)
        let parameter = hidden.DefineGenericParameters("T")[0]
        hidden.AddInterfaceImplementation(contract.MakeGenericType(parameter))
        let flags = MethodAttributes.Private | MethodAttributes.Final | newSlot
        let _ = DefineMutator(hidden, "Apply", flags, []Type{typeof(int32)})
        let _ = DefineMutator(hidden, "Apply", flags, []Type{parameter})
        let _ = hidden.CreateType()
        let closed = module.DefineType("Fixture.Closed", TypeAttributes.NotPublic, hidden.MakeGenericType(typeof(int32)))
        let _ = closed.CreateType()

        // Emit a MemberRef body for Hidden<!0>::Apply(!0) rather than the usual MethodDef.
        let metadata = builder.GenerateMetadata(out let il, out let fieldData)
        let owner = TypeDefinitionHandle(MetadataTokens.EntityHandle(hidden.MetadataToken))
        let interfaceType = TypeDefinitionHandle(MetadataTokens.EntityHandle(contract.MetadataToken))
        let bodyRef = GenericApplyReference(metadata, owner)
        let declarationRef = GenericApplyReference(metadata, interfaceType)
        let _ = metadata.AddMethodImplementation(owner, bodyRef, declarationRef)
        let image = BlobBuilder()
        ManagedPEBuilder(PEHeaderBuilder.CreateLibraryHeader(), MetadataRootBuilder(metadata), il, fieldData).Serialize(image)
        File.WriteAllBytes(path, image.ToArray())

        using let assembly = ManagedAssembly(path)
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        Assert.Equal("ProcessGlobalMutator: method Private Fixture.Hidden`1::Apply(!0):Void", Assert.Single(errors))
    }

    private func GenericApplyReference(metadata MetadataBuilder, owner TypeDefinitionHandle) MemberReferenceHandle {
        let type = BlobBuilder()
        BlobEncoder(type).TypeSpecificationSignature().GenericInstantiation(owner, 1, false).AddArgument().GenericTypeParameter(0)
        let parent = metadata.AddTypeSpecification(metadata.GetOrAddBlob(type))

        let signature = BlobBuilder()
        BlobEncoder(signature).MethodSignature(SignatureCallingConvention.Default, 0, true).Parameters(1, out let returns, out let parameters)
        returns.Void()
        parameters.AddParameter().Type().GenericTypeParameter(0)
        return metadata.AddMemberReference(parent, metadata.GetOrAddString("Apply"), metadata.GetOrAddBlob(signature))
    }

    @Theory
    @InlineData(MethodAttributes.Private)
    @InlineData(MethodAttributes.Public)
    @InlineData(MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.NewSlot)
    @Trait("CiScope", "PrPortable")
    public func NonSlotInterfaceHelperDoesNotExposeSameNamedClassMethod(attributes MethodAttributes) {
        using let temp = TestTempDirectory("interface-helper")
        let path = temp.ChildPath("Synthetic.Core.dll")
        let builder = PersistedAssemblyBuilder(AssemblyName("Synthetic.Core"), typeof(Object).Assembly)
        let module = builder.DefineDynamicModule("Synthetic.Core.dll")
        let contract = module.DefineType("Fixture.IHelper", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract)
        let helper = contract.DefineMethod("Helper", attributes, typeof(Void), Type.EmptyTypes)
        helper.GetILGenerator().Emit(OpCodes.Ret)
        let _ = contract.CreateType()

        let hidden = module.DefineType("Fixture.Hidden", TypeAttributes.NotPublic)
        hidden.AddInterfaceImplementation(contract)
        let _ = DefineMutator(hidden, "Helper", MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot)
        let _ = hidden.CreateType()
        builder.Save(path)

        using let assembly = ManagedAssembly(path)
        let exposure = CoreExposure(assembly)
        Assert.Empty(exposure.Check(exposure.Entries.ToArray()))
    }

    private func DefineMutator(owner TypeBuilder, name string, attributes MethodAttributes) MethodBuilder ->
        DefineMutator(owner, name, attributes, Type.EmptyTypes)

    private func DefineMutator(owner TypeBuilder, name string, attributes MethodAttributes, parameters []Type) MethodBuilder {
        let method = owner.DefineMethod(name, attributes, typeof(Void), parameters)
        let ctor = typeof(ProcessGlobalMutatorAttribute).GetConstructor(Type.EmptyTypes)!!
        method.SetCustomAttribute(CustomAttributeBuilder(ctor, Array.Empty[object?]()))
        method.GetILGenerator().Emit(OpCodes.Ret)
        return method
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func InternalBaseClassOverridesRejectMutatorsWithoutInterfaces() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        let joined = string.Join("\n", errors)

        Assert.Contains("ProcessGlobalMutator: method Public Fixture.InternalToStringMutator::ToString():String", errors)
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.InternalToStringMutator::Equals(Object):Boolean", errors)
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.InternalToStringMutator::GetHashCode():Int32", errors)
        Assert.Contains("ProcessGlobalMutator: type NotPublic Fixture.InternalTypeMutatorToString : [System.Runtime]System.Object", errors)
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.InternalBaseOverrideMutator::Act():Void", errors)
        Assert.Contains("ProcessGlobalMutator: method Family Fixture.InternalBaseOverrideMutator::Protect():Void", errors)
        Assert.Contains("ProcessGlobalMutator: property Fixture.InternalBaseOverrideMutator::Label():String", errors)
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.InternalTransitiveBaseMutator::Act():Void", errors)
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.InternalClockMutator::GetUtcNow():[System.Runtime]System.DateTimeOffset", errors)

        Assert.DoesNotContain("InternalHook(", joined, StringComparison.Ordinal)
        Assert.DoesNotContain("InternalVirtual(", joined, StringComparison.Ordinal)
        Assert.DoesNotContain("Unrelated(", joined, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.InternalCleanToString", joined, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.InternalBaseMiddle", joined, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.InternalOnlyVirtualBase", joined, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.InternalOnlyVirtualDerived", joined, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted:", joined, StringComparison.Ordinal)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public async func ExternalFriendBaseInterfaceSlotsRejectOnlyCallableMutatorOverrides() Task {
        using let temp = TestTempDirectory("external-interface-slot")
        let output = await FixtureTools.Build("ExposureCore", temp.Path)
        using let assembly = ManagedAssembly(Path.Combine(output, "Galaxy.Runtime.Core.dll"))
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.FriendDisposableMutator::Dispose():Void", errors)
        Assert.Contains("ProcessGlobalMutator: method Public Fixture.FriendInheritedDisposableMutator::Dispose():Void", errors)
        Assert.Equal(2, errors.Length)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func MethodImplBaseClassOverridesRejectMutatorsOnHiddenTypes() {
        using let temp = TestTempDirectory("methodimpl-base")
        let dllPath = Path.Combine(temp.Path, "Synthetic.Core.dll")
        let builder = PersistedAssemblyBuilder(AssemblyName("Synthetic.Core"), typeof(Object).Assembly)
        let module = builder.DefineDynamicModule("Synthetic.Core.dll")
        let mutatorCtor = typeof(ProcessGlobalMutatorAttribute).GetConstructor(Type.EmptyTypes)!!
        let mutatorAttr = CustomAttributeBuilder(mutatorCtor, Array.Empty[object?]())

        let visibleBase = module.DefineType("Fixture.VisibleBase", TypeAttributes.Public | TypeAttributes.Class)
        let baseAct = visibleBase.DefineMethod(
            "Act",
            MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot | MethodAttributes.HideBySig,
            typeof(Void),
            Type.EmptyTypes
        )
        baseAct.GetILGenerator().Emit(OpCodes.Ret)
        let baseInternal = visibleBase.DefineMethod(
            "InternalOnly",
            MethodAttributes.Assembly | MethodAttributes.Virtual | MethodAttributes.NewSlot | MethodAttributes.HideBySig,
            typeof(Void),
            Type.EmptyTypes
        )
        baseInternal.GetILGenerator().Emit(OpCodes.Ret)
        let _ = visibleBase.CreateType()

        let hiddenObjectOverride = module.DefineType("Fixture.HiddenObjectMethodImpl", TypeAttributes.NotPublic | TypeAttributes.Class)
        let secretToString = hiddenObjectOverride.DefineMethod(
            "SecretToString",
            MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.NewSlot | MethodAttributes.Final | MethodAttributes.HideBySig,
            typeof(string),
            Type.EmptyTypes
        )
        secretToString.SetCustomAttribute(mutatorAttr)
        let toStringIl = secretToString.GetILGenerator()
        toStringIl.Emit(OpCodes.Ldstr, "mutated")
        toStringIl.Emit(OpCodes.Ret)
        hiddenObjectOverride.DefineMethodOverride(secretToString, typeof(Object).GetMethod("ToString")!!)
        let _ = hiddenObjectOverride.CreateType()

        let hiddenBaseOverride = module.DefineType("Fixture.HiddenBaseMethodImpl", TypeAttributes.NotPublic | TypeAttributes.Class, visibleBase)
        let secretAct = hiddenBaseOverride.DefineMethod(
            "SecretAct",
            MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.NewSlot | MethodAttributes.Final | MethodAttributes.HideBySig,
            typeof(Void),
            Type.EmptyTypes
        )
        secretAct.SetCustomAttribute(mutatorAttr)
        secretAct.GetILGenerator().Emit(OpCodes.Ret)
        hiddenBaseOverride.DefineMethodOverride(secretAct, baseAct)

        let secretInternal = hiddenBaseOverride.DefineMethod(
            "SecretInternal",
            MethodAttributes.Private | MethodAttributes.Virtual | MethodAttributes.NewSlot | MethodAttributes.Final | MethodAttributes.HideBySig,
            typeof(Void),
            Type.EmptyTypes
        )
        secretInternal.SetCustomAttribute(mutatorAttr)
        secretInternal.GetILGenerator().Emit(OpCodes.Ret)
        hiddenBaseOverride.DefineMethodOverride(secretInternal, baseInternal)
        let _ = hiddenBaseOverride.CreateType()

        builder.Save(dllPath)

        using let assembly = ManagedAssembly(dllPath)
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        let joined = string.Join("\n", errors)

        Assert.Contains("ProcessGlobalMutator: method Private Fixture.HiddenObjectMethodImpl::SecretToString():String", errors)
        Assert.Contains("ProcessGlobalMutator: method Private Fixture.HiddenBaseMethodImpl::SecretAct():Void", errors)
        Assert.DoesNotContain("SecretInternal(", joined, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted:", joined, StringComparison.Ordinal)

        let entries = string.Join("\n", exposure.Entries)
        Assert.Contains("type Public Fixture.VisibleBase", entries, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.HiddenObjectMethodImpl", entries, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.HiddenBaseMethodImpl", entries, StringComparison.Ordinal)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func InternalVisibleInterfaceImplementationsAreExcludedFromAllowlist() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let unlisted = string.Join("\n", exposure.Check(Array.Empty[string]()))

        Assert.Contains("Unlisted: type Public Fixture.VisibleFactory", unlisted, StringComparison.Ordinal)
        Assert.Contains("Unlisted: type Public Fixture.VisibleBase", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.InternalClean", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.InternalCleanToString", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.InternalVisibleBase", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.InternalBaseMiddle", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.InternalOnlyVirtualBase", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Fixture.InternalOnlyVirtualDerived", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: type NotPublic Fixture.InternalImplicit", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: method Public Fixture.InternalImplicit", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: type NotPublic Fixture.InternalExplicit", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: method Private Fixture.InternalExplicit", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: type NotPublic Fixture.InternalInherited", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: type NotPublic Fixture.InternalDerivedMutator", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: type NestedPrivate Fixture.VisibleFactory+NestedPrivateMutator", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: type NotPublic Fixture.InternalToStringMutator", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: method Public Fixture.InternalToStringMutator", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: type NotPublic Fixture.InternalTypeMutatorToString", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: type NotPublic Fixture.InternalBaseOverrideMutator", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: method Public Fixture.InternalBaseOverrideMutator", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: type NotPublic Fixture.InternalTransitiveBaseMutator", unlisted, StringComparison.Ordinal)
        Assert.DoesNotContain("Unlisted: type NotPublic Fixture.InternalClockMutator", unlisted, StringComparison.Ordinal)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func RemovedSurfaceMustLeaveTheAllowlist() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let allowed = exposure.Entries.Append("type Public Fixture.Removed").ToArray()
        Assert.Contains("Stale: type Public Fixture.Removed", exposure.Check(allowed))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    @Trait("CiScope", "PrPortable")
    public func GenericConstraintChangesRequireAnAllowlistUpdate(methodConstraint bool) {
        using let temp = TestTempDirectory("generic-constraints")
        let before = temp.ChildPath("before.dll")
        let after = temp.ChildPath("after.dll")
        WriteConstraintFixture(before, false, false)
        WriteConstraintFixture(after, !methodConstraint, methodConstraint)

        using let baseline = ManagedAssembly(before)
        let approved = CoreExposure(baseline)
        let allowlist = approved.Entries.ToArray()
        Assert.Empty(approved.Check(allowlist))
        using let changed = ManagedAssembly(after)
        let errors = CoreExposure(changed).Check(allowlist)
        Assert.Equal(2, errors.Length)
        if methodConstraint {
            let prefix = "method Public Fixture.Contract`1::Build``1():Void where !!0: [NotNullableValueTypeConstraint, DefaultConstructorConstraint]"
            let valueType = "[System.Private.CoreLib]System.ValueType"
            Assert.Contains("Stale: $prefix [System.Private.CoreLib]System.IComparable`1<!!0>, $valueType", errors)
            Assert.Contains("Unlisted: $prefix [System.Private.CoreLib]System.IEquatable`1<!!0>, $valueType", errors)
        } else {
            let prefix = "type Public Fixture.Contract`1 where !0: [Covariant, ReferenceTypeConstraint]"
            Assert.Contains("Stale: $prefix [System.Private.CoreLib]System.IDisposable", errors)
            Assert.Contains("Unlisted: $prefix [System.Private.CoreLib]System.IAsyncDisposable", errors)
        }
    }

    private func WriteConstraintFixture(path string, changeType bool, changeMethod bool) {
        let builder = PersistedAssemblyBuilder(AssemblyName("Synthetic.Core"), typeof(Object).Assembly)
        let module = builder.DefineDynamicModule("Synthetic.Core.dll")
        let contract = module.DefineType("Fixture.Contract`1", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract)
        let typeParameter = contract.DefineGenericParameters("T")[0]
        typeParameter.SetGenericParameterAttributes(GenericParameterAttributes.Covariant | GenericParameterAttributes.ReferenceTypeConstraint)
        typeParameter.SetInterfaceConstraints(if changeType { typeof(IAsyncDisposable) } else { typeof(IDisposable) })

        let method = contract.DefineMethod(
            "Build", MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot | MethodAttributes.Abstract,
            typeof(Void), Type.EmptyTypes
        )
        let methodParameter = method.DefineGenericParameters("U")[0]
        methodParameter.SetGenericParameterAttributes(GenericParameterAttributes.NotNullableValueTypeConstraint | GenericParameterAttributes.DefaultConstructorConstraint)
        methodParameter.SetBaseTypeConstraint(typeof(ValueType))
        let bound = if changeMethod { typeof(IEquatable[object]) } else { typeof(IComparable[object]) }
        methodParameter.SetInterfaceConstraints(bound.GetGenericTypeDefinition().MakeGenericType(methodParameter))
        let _ = contract.CreateType()
        builder.Save(path)
    }
}
