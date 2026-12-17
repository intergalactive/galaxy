package Fixture

import Galaxy.Base

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Runtime.Fixture")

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
