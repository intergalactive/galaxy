package Galaxy.Sdk

import Galaxy.Base.Strings
import System

internal enum SdkCallbackScope { Unhandled, ClientGlobal, ClientSession }

// The request routes are the implemented subset of the delivery registry in ADR-0155.
internal shared class SdkCallbackRoutes {
    internal func Scope(method string) SdkCallbackScope -> switch method {
        case "userInput.request": SdkCallbackScope.ClientSession
        case "installations.confirm": SdkCallbackScope.ClientGlobal
        default: SdkCallbackScope.Unhandled
    }

    internal func MissingSessionId(method string) SdkCallbackRoutingError ->
        SdkCallbackRoutingError(InterfaceStrings.Format("SX-006", []StringSlot{StringSlot("method", method)}))

    internal func UnknownSession(id string) SdkCallbackRoutingError ->
        SdkCallbackRoutingError(InterfaceStrings.Format(StringKeys.S16_017, []StringSlot{StringSlot("id", id)}))

    internal func MissingUserInputHandler() SdkCallbackRoutingError ->
        SdkCallbackRoutingError(InterfaceStrings.Format(StringKeys.S16_018))
}

internal sealed class SdkCallbackRoutingError(message string) : Exception(message) { }
