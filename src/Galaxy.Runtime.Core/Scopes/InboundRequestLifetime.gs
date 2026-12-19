package Galaxy.Runtime.Core

import System
import System.Threading
import System.Threading.Tasks

// The owned task links PeerToken to the connection. Only admission uses the
// connection token alone, so peer cancellation cannot interrupt admission.
internal sealed class InboundRequestLifetime {
    private let gate object = Object()
    private let signal CancellationTokenSource = CancellationTokenSource()
    private var admitting bool = true
    private var requested bool
    private var settled bool
    private var signaling Task?

    internal prop PeerToken CancellationToken -> signal.Token
    internal prop IsAdmitting bool -> admitting

    internal func Cancel() {
        lock gate {
            if settled || requested { return }
            requested = true
            if !admitting { StartSignalLocked() }
        }
    }

    internal func EnterHandler(token CancellationToken) {
        lock gate {
            admitting = false
            if requested { StartSignalLocked() }
        }
        // The link is propagated by CancelAsync callbacks, not synchronously.
        // Do not invoke the handler if peer cancellation won during admission.
        if signal.IsCancellationRequested { throw OperationCanceledException(PeerToken) }
        token.ThrowIfCancellationRequested()
    }

    private func StartSignalLocked() {
        signaling = signal.CancelAsync()
    }

    internal func Settle() {
        var pending Task?
        lock gate {
            if settled { return }
            settled = true
            pending = signaling
        }
        if pending == nil || pending.IsCompleted {
            DisposeSignal(pending)
        } else {
            pending.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> DisposeSignal(pending))
        }
    }

    private func DisposeSignal(pending Task?) {
        // Never wait for cancellation callbacks, which may await the request.
        let _ = pending?.Exception
        signal.Dispose()
    }
}
