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

public open class VisibleSource {
    public open prop Current Object -> Object()
}

// A covariant getter override takes a new slot bound to its base getter by a MethodImpl, so
// VisibleSource -> NarrowSource -> NarrowerSource is a transitive MethodImpl chain. ReusedSource
// overrides NarrowSource's new slot implicitly.
internal open class NarrowSource : VisibleSource {
    @ProcessGlobalMutator
    public override prop Current Exception {
        get {
            Console.WriteLine("property SeamHost.NarrowSource::Current():[System.Runtime]System.Exception")
            return Exception()
        }
    }
}

internal class NarrowerSource : NarrowSource {
    @ProcessGlobalMutator
    public override prop Current ArgumentException {
        get {
            Console.WriteLine("property SeamHost.NarrowerSource::Current():[System.Runtime]System.ArgumentException")
            return ArgumentException()
        }
    }
}

internal class ReusedSource : NarrowSource {
    @ProcessGlobalMutator
    public override prop Current Exception {
        get {
            Console.WriteLine("property SeamHost.ReusedSource::Current():[System.Runtime]System.Exception")
            return Exception()
        }
    }
}

// IObserver<T>, string and Exception are referenced through System.Runtime, whose runtime facade
// forwards them to System.Private.CoreLib. Dispatch never reaches the decoys; R5 reports them
// only if it cannot resolve the forwarded contract and exposes every public virtual instead.
internal class ForwardedExplicit : IObserver[string] {
    @ProcessGlobalMutator
    private func (IObserver[string]) OnError(error Exception) {
        Console.WriteLine(
            "Private SeamHost.ForwardedExplicit::System.IObserver`1[[System.String, System.Runtime, Version=11.0.0.0, " +
            "Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a]].OnError([System.Runtime]System.Exception):Void"
        )
    }

    @ProcessGlobalMutator
    public open func OnError(error Exception) {
        Console.WriteLine("DECOY SeamHost.ForwardedExplicit::OnError")
    }

    public func OnNext(value string) { }

    public func OnCompleted() { }
}

internal open class ForwardedObserver : IObserver[int32] {
    @ProcessGlobalMutator
    public open func OnError(error Exception) {
        Console.WriteLine("Public SeamHost.ForwardedObserver::OnError([System.Runtime]System.Exception):Void")
    }

    @ProcessGlobalMutator
    public open func OnError(error ArgumentException) {
        Console.WriteLine("DECOY SeamHost.ForwardedObserver::OnError")
    }

    public func OnNext(value int32) { }

    public func OnCompleted() { }
}

internal class ForwardedOverride : ForwardedObserver {
    @ProcessGlobalMutator
    public override func OnError(error Exception) {
        Console.WriteLine("Public SeamHost.ForwardedOverride::OnError([System.Runtime]System.Exception):Void")
    }
}

internal shared class DispatchProbe {
    internal func Run() {
        InvokeClosed(ClosedOverload())
        let inherited = InheritedDispatch()
        InvokeInterface(inherited)
        InvokeBase(inherited)
        InvokeSource(NarrowSource())
        InvokeSource(NarrowerSource())
        InvokeSource(ReusedSource())
        InvokeTextObserver(ForwardedExplicit())
        InvokeCountObserver(ForwardedObserver())
        InvokeCountObserver(ForwardedOverride())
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

    @MethodImpl(MethodImplOptions.NoInlining)
    private func InvokeSource(receiver VisibleSource) {
        let _ = receiver.Current
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func InvokeTextObserver(receiver IObserver[string]) {
        receiver.OnError(Exception())
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func InvokeCountObserver(receiver IObserver[int32]) {
        receiver.OnError(Exception())
    }
}
