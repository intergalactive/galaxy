package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Contracts
import System.Globalization

internal enum RequestStage { Admission, Shutdown, Routing, Session, Finalization }
internal data class RequestRejection(Stage RequestStage, Code int32)

internal shared class RequestAdmission {
    internal func Inactive(number uint32) RequestErrorEnvelope -> RequestErrorEnvelope(RequestErrorCode.ConnectionInactive,
        InterfaceStrings.Format("SX-002", []StringSlot{StringSlot("n", number.ToString(CultureInfo.InvariantCulture))}), nil)

    internal func CheckAccess(connection ConnectionScope, route NativeContractRoute?) RequestErrorEnvelope? {
        // The generated noExtension flag is retained; extension admission belongs to its owning slice.
        if route?.Access.LocalAuthority == true && !connection.HasLocalAuthority {
            let method = route.WireName
            return RequestErrorEnvelope(RequestErrorCode.LocalAuthorityRequired,
                InterfaceStrings.Format("S02-018", []StringSlot{StringSlot("method", method)}),
                RequestErrorFinalization.StringData("method", method))
        }
        return nil
    }

    internal func CheckShutdown(phase RequestShutdownPhase, connection ConnectionScope, request Request) RequestErrorEnvelope? {
        let method = request.Method
        if phase == RequestShutdownPhase.Running ||
           method == "runtime.shutdown" ||
           (phase == RequestShutdownPhase.Preparing && (method is "session.detach" or "session.destroy" or "status.get")) ||
           (method == "session.detach" && connection.SupervisedHost) ||
           connection.MatchesSettlement(request) {
            return nil
        }
        return RequestErrorEnvelope(RequestErrorCode.ShuttingDown, "SERVER_SHUTTING_DOWN", nil)
    }

    internal func Unhandled(method string) RequestErrorEnvelope -> RequestErrorEnvelope(RequestErrorCode.MethodNotFound,
        InterfaceStrings.Format("S02-003", []StringSlot{StringSlot("method", method)}), nil)
}
