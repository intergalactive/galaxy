package Fixture

import Galaxy.Base
import System

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Runtime.Fixture")
@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Runtime")
@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("galaxy-runtime")
@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Tui, PublicKey=00000000000000000400000000000000")
@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Base")
@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("galaxyd")
@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Architecture.Tests")

public open class Leaked {
    public prop Feature Leaf -> Leaf()

    @ProcessGlobalMutator
    public func Mutate() { }

    public func Mutate(value int32) { }

    @ProcessGlobalMutator
    protected class Nested { }
}

internal class Hidden {
    @ProcessGlobalMutator
    public func Mutate() { }
}

public interface IVisible {
    func Read() int32;
    func Change();
    prop Name string { get; }
    event Changed Action
}

public interface IGeneric[T] {
    func Write(value T);
}

internal interface IHidden[T] {
    func Secret(value T);
}

public class Explicit : IVisible, IGeneric[int32], IHidden[int32], IDisposable {
    private func (IVisible) Read() int32 -> 42

    @ProcessGlobalMutator
    private func (IVisible) Change() { }

    @ProcessGlobalMutator
    private prop (IVisible) Name string -> "explicit"

    @ProcessGlobalMutator
    private event (IVisible) Changed Action {
        add { }
        remove { }
    }

    private func (IGeneric[int32]) Write(value int32) { }
    private func (IDisposable) Dispose() { }

    @ProcessGlobalMutator
    private func (IHidden[int32]) Secret(value int32) { }
}

internal interface IInternalDerived : IVisible {
    func InternalOnly();
}

internal class InternalImplicit : IVisible, IGeneric[int32], IHidden[int32], IDisposable {
    public func Read() int32 -> 42

    @ProcessGlobalMutator
    public func Change() { }

    @ProcessGlobalMutator
    public prop Name string -> "internal-implicit"

    @ProcessGlobalMutator
    public event Changed Action {
        add { }
        remove { }
    }

    @ProcessGlobalMutator
    public func Write(value int32) { }

    @ProcessGlobalMutator
    public func Dispose() { }

    @ProcessGlobalMutator
    public func Secret(value int32) { }

    @ProcessGlobalMutator
    public func Unrelated() { }
}

internal open class InternalExplicit : IVisible, IGeneric[int32], IHidden[int32], IDisposable {
    private func (IVisible) Read() int32 -> 42

    public open func Change() { }

    @ProcessGlobalMutator
    private func (IVisible) Change() { }

    @ProcessGlobalMutator
    private prop (IVisible) Name string -> "internal-explicit"

    @ProcessGlobalMutator
    private event (IVisible) Changed Action {
        add { }
        remove { }
    }

    @ProcessGlobalMutator
    private func (IGeneric[int32]) Write(value int32) { }

    @ProcessGlobalMutator
    private func (IDisposable) Dispose() { }

    @ProcessGlobalMutator
    private func (IHidden[int32]) Secret(value int32) { }

    @ProcessGlobalMutator
    public func Unrelated() { }
}

internal class InternalUnrelatedOverride : InternalExplicit {
    @ProcessGlobalMutator
    public override func Change() { }
}

internal open class InternalGenericExplicit[T] : IGeneric[T] {
    public open func Write(value T) { }
    private func (IGeneric[T]) Write(value T) { }
}

internal class InternalClosedOverride : InternalGenericExplicit[int32] {
    @ProcessGlobalMutator
    public override func Write(value int32) { }
}

@ProcessGlobalMutator
internal open class InternalMutatorBase {
    public open func Write(value int32) { }
}

internal class InternalInheritedImplementation : InternalMutatorBase, IGeneric[int32] { }

internal class InternalInherited : IInternalDerived {
    public func Read() int32 -> 42

    @ProcessGlobalMutator
    public func Change() { }

    public prop Name string -> "internal-inherited"

    public event Changed Action {
        add { }
        remove { }
    }

    @ProcessGlobalMutator
    public func InternalOnly() { }
}

internal open class InternalVisibleBase : IVisible {
    public func Read() int32 -> 42
    public open func Change() { }
    public prop Name string -> "internal-base"
    public event Changed Action {
        add { }
        remove { }
    }
}

internal class InternalDerivedMutator : InternalVisibleBase {
    @ProcessGlobalMutator
    public override func Change() { }
}

internal class InternalClean : IVisible {
    public func Read() int32 -> 42
    public func Change() { }
    public prop Name string -> "internal-clean"
    public event Changed Action {
        add { }
        remove { }
    }
}

public open class VisibleBase {
    public open func Act() { }
    protected open func Protect() { }
    public open prop Label string -> "visible-base"
    internal open func InternalHook() { }
}

internal class InternalToStringMutator {
    @ProcessGlobalMutator
    public override func ToString() string -> "mutated-to-string"

    @ProcessGlobalMutator
    public override func Equals(other object?) bool -> false

    @ProcessGlobalMutator
    public override func GetHashCode() int32 -> 0

    @ProcessGlobalMutator
    public func Unrelated() { }
}

@ProcessGlobalMutator
internal class InternalTypeMutatorToString {
    public override func ToString() string -> "type-mutated"
}

internal class InternalCleanToString {
    public override func ToString() string -> "clean-to-string"
}

internal class InternalBaseOverrideMutator : VisibleBase {
    @ProcessGlobalMutator
    public override func Act() { }

    @ProcessGlobalMutator
    protected override func Protect() { }

    @ProcessGlobalMutator
    public override prop Label string -> "mutated-label"

    @ProcessGlobalMutator
    internal override func InternalHook() { }

    @ProcessGlobalMutator
    public func Unrelated() { }
}

internal open class InternalBaseMiddle : VisibleBase {
    public open override func Act() { }
}

internal class InternalTransitiveBaseMutator : InternalBaseMiddle {
    @ProcessGlobalMutator
    public override func Act() { }
}

internal open class InternalOnlyVirtualBase {
    public open func InternalVirtual() { }
}

internal class InternalOnlyVirtualDerived : InternalOnlyVirtualBase {
    @ProcessGlobalMutator
    public override func InternalVirtual() { }
}

internal class InternalClockMutator : TimeProvider {
    @ProcessGlobalMutator
    public override func GetUtcNow() DateTimeOffset -> DateTimeOffset.UnixEpoch
}

public shared class VisibleFactory {
    private class NestedPrivateMutator : IVisible {
        public func Read() int32 -> 42

        @ProcessGlobalMutator
        public func Change() { }

        public prop Name string -> "nested-private"

        public event Changed Action {
            add { }
            remove { }
        }
    }

    public func CreateImplicit() IVisible -> InternalImplicit()
    public func CreateExplicit() IVisible -> InternalExplicit()
    public func CreateInherited() IVisible -> InternalInherited()
    public func CreateDerived() IVisible -> InternalDerivedMutator()
    public func CreateNestedPrivate() IVisible -> NestedPrivateMutator()
    public func CreateClean() IVisible -> InternalClean()
    public func CreateToStringMutator() object -> InternalToStringMutator()
    public func CreateCleanToString() object -> InternalCleanToString()
    public func CreateBaseOverrideMutator() VisibleBase -> InternalBaseOverrideMutator()
    public func CreateTransitiveBaseMutator() VisibleBase -> InternalTransitiveBaseMutator()
    public func CreateClockMutator() TimeProvider -> InternalClockMutator()
}
