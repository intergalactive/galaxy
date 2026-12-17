package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Base
import Galaxy.Testing.Common
import System
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Emit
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
    public func InheritedInterfaceMethodExposesItsDeclaringType() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        Assert.Contains("ProcessGlobalMutator: type NotPublic Fixture.InternalMutatorBase : [System.Runtime]System.Object", errors)
    }

    @Fact
    public func InheritedExplicitImplementationDoesNotExposeUnrelatedOverride() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let errors = exposure.Check(exposure.Entries.ToArray())
        Assert.Contains("ProcessGlobalMutator: method Private Fixture.InternalExplicit::Fixture.IVisible.Change():Void", errors)
        Assert.DoesNotContain("ProcessGlobalMutator: method Public Fixture.InternalUnrelatedOverride::Change():Void", errors)
        Assert.DoesNotContain("ProcessGlobalMutator: method Public Fixture.InternalClosedOverride::Write(Int32):Void", errors)
    }

    @Fact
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
    public func PrivateInterfaceHelperDoesNotExposeSameNamedClassMethod() {
        using let temp = TestTempDirectory("interface-helper")
        let path = temp.ChildPath("Synthetic.Core.dll")
        let builder = PersistedAssemblyBuilder(AssemblyName("Synthetic.Core"), typeof(Object).Assembly)
        let module = builder.DefineDynamicModule("Synthetic.Core.dll")
        let contract = module.DefineType("Fixture.IHelper", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract)
        let helper = contract.DefineMethod("Helper", MethodAttributes.Private, typeof(Void), Type.EmptyTypes)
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

    private func DefineMutator(owner TypeBuilder, name string, attributes MethodAttributes) MethodBuilder {
        let method = owner.DefineMethod(name, attributes, typeof(Void), Type.EmptyTypes)
        let ctor = typeof(ProcessGlobalMutatorAttribute).GetConstructor(Type.EmptyTypes)!!
        method.SetCustomAttribute(CustomAttributeBuilder(ctor, Array.Empty[object?]()))
        method.GetILGenerator().Emit(OpCodes.Ret)
        return method
    }

    @Fact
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
    public func RemovedSurfaceMustLeaveTheAllowlist() {
        using let assembly = graph.Open("Galaxy.Runtime.Core")
        let exposure = CoreExposure(assembly)
        let allowed = exposure.Entries.Append("type Public Fixture.Removed").ToArray()
        Assert.Contains("Stale: type Public Fixture.Removed", exposure.Check(allowed))
    }
}
