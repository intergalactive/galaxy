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
