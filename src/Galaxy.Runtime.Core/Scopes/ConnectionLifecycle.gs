package Galaxy.Runtime.Core

internal enum ConnectionPhase { Open, Unauthenticated, Active, Closing, Closed }
internal enum AttachmentPhase { None, Provisional, Subscribed, Detaching }

internal shared class ConnectionLifecycle {
    internal func Allows(from ConnectionPhase, to ConnectionPhase) bool ->
        switch from {
            case ConnectionPhase.Open: to is ConnectionPhase.Unauthenticated or ConnectionPhase.Active
            case ConnectionPhase.Unauthenticated: to is ConnectionPhase.Unauthenticated or ConnectionPhase.Active or ConnectionPhase.Closing
            case ConnectionPhase.Active: to is ConnectionPhase.Active or ConnectionPhase.Closing
            case ConnectionPhase.Closing: to == ConnectionPhase.Closed
            default: false
        }

    internal func Allows(from AttachmentPhase, to AttachmentPhase) bool ->
        switch from {
            case AttachmentPhase.None: to == AttachmentPhase.Provisional
            case AttachmentPhase.Provisional: to == AttachmentPhase.Subscribed
            case AttachmentPhase.Subscribed: to == AttachmentPhase.Detaching
            case AttachmentPhase.Detaching: to == AttachmentPhase.None
            default: false
        }
}
