package Galaxy.Runtime.Core

import System
import System.Threading

internal struct NonblockingCancellationRegistration : IDisposable {
    private let registration CancellationTokenRegistration

    internal init(registration CancellationTokenRegistration) {
        this.registration = registration
    }

    public func Dispose() {
        let _ = registration.Unregister()
    }
}
