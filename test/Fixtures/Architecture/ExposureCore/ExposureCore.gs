package Fixture

import Galaxy.Base

internal class FriendDisposableMutator : FriendDisposable {
    @ProcessGlobalMutator
    public override func Dispose() { }

    @ProcessGlobalMutator
    public override func Unrelated() { }
}

internal class FriendDisposableClean : FriendDisposable {
    public override func Dispose() { }
}

internal class FriendInheritedDisposableMutator : FriendInheritedDisposable {
    @ProcessGlobalMutator
    public override func Dispose() { }
}

internal class FriendExplicitDisposableUnrelated : FriendExplicitDisposable {
    @ProcessGlobalMutator
    public override func Dispose() { }
}
