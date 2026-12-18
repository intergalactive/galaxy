package SeamHost

import Galaxy.Base
import System
import System.Runtime.CompilerServices

public interface IOverload[T] {
    func Apply(value T);
}

internal open class OverloadBase[T] : IOverload[T] {
    // The test uses this attribute only to observe which bodies R5 selects.
    @ProcessGlobalMutator
    public open func Apply(value T) {
        Console.WriteLine("Public SeamHost.OverloadBase`1::Apply(!0):Void")
    }

    @ProcessGlobalMutator
    public open func Apply(value int32) {
        Console.WriteLine("Public SeamHost.OverloadBase`1::Apply(Int32):Void")
    }
}

internal class ClosedOverload : OverloadBase[int32] { }

public interface IInheritedDispatch {
    func Visit();
}

public open class VisibleDispatchBase {
    public open func VisitBase() {
        Console.WriteLine("Public SeamHost.VisibleDispatchBase::VisitBase():Void")
    }
}

internal open class ExplicitDispatchBase : VisibleDispatchBase, IInheritedDispatch {
    @ProcessGlobalMutator
    private func (IInheritedDispatch) Visit() {
        Console.WriteLine("Private SeamHost.ExplicitDispatchBase::SeamHost.IInheritedDispatch.Visit():Void")
    }
}

internal class InheritedDispatch : ExplicitDispatchBase {
    @ProcessGlobalMutator
    public override func VisitBase() {
        Console.WriteLine("Public SeamHost.InheritedDispatch::VisitBase():Void")
    }
}

internal shared class DispatchProbe {
    internal func Run() {
        InvokeClosed(ClosedOverload())
        let inherited = InheritedDispatch()
        InvokeInterface(inherited)
        InvokeBase(inherited)
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func InvokeClosed(receiver IOverload[int32]) {
        receiver.Apply(17)
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func InvokeInterface(receiver IInheritedDispatch) {
        receiver.Visit()
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func InvokeBase(receiver VisibleDispatchBase) {
        receiver.VisitBase()
    }
}
