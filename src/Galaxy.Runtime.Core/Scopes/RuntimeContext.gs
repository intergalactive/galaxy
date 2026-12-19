package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency

// Carry opaque, typed capabilities rather than granting blanket approval
// or prescribing the shape of a protocol request in the context mechanism.
internal interface IPermissionPreApproval { }
internal interface IClientRequestContext { }
internal interface IProgramCallContext { }

internal shared class RuntimeContext {
    internal let HostEventIsolationId AmbientSlot[uint32?] = AmbientSlot[uint32?]()
    internal let PermissionPreApproval AmbientSlot[IPermissionPreApproval?] = AmbientSlot[IPermissionPreApproval?]()
    internal let CurrentClientRequest AmbientSlot[IClientRequestContext?] = AmbientSlot[IClientRequestContext?]()
    internal let Dispatch AmbientSlot[RequestDispatch?] = AmbientSlot[RequestDispatch?]()
    internal let ProgramCallContext AmbientSlot[IProgramCallContext?] = AmbientSlot[IProgramCallContext?]()
}
