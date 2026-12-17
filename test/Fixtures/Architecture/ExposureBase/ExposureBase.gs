package Galaxy.Base

import System

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Runtime.Core")

public class ProcessGlobalMutatorAttribute : Attribute { }

internal open class FriendDisposable : IDisposable {
    public open func Dispose() { }
    public open func Unrelated() { }
}

internal open class FriendSlot {
    public open func Dispose() { }
}

internal open class FriendInheritedDisposable : FriendSlot, IDisposable { }

internal open class FriendExplicitDisposable : IDisposable {
    public open func Dispose() { }
    private func (IDisposable) Dispose() { }
}
