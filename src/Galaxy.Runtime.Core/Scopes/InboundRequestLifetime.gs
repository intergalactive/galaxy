package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import System
import System.Globalization
import System.Numerics
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class InboundRequestId {
    internal func Read(id JsonElement) (JsonValueKind, string)? {
        if id.ValueKind == JsonValueKind.String {
            return (JsonValueKind.String, id.GetString()!!)
        }
        if id.ValueKind != JsonValueKind.Number { return nil }
        let raw = id.GetRawText()
        if raw.Length > Limits.MaxRawRequestIdBytes { return nil }
        let exponentAt = raw.AsSpan().IndexOfAny('e', 'E')
        let unsignedStart = raw[0] == '-' ? 1 : 0
        let end = exponentAt < 0 ? raw.Length : exponentAt
        let significand = raw.Substring(unsignedStart, end - unsignedStart)
        let point = significand.IndexOf('.')
        let digits = significand.Replace(".", "").TrimStart('0')
        if digits.Length == 0 { return (JsonValueKind.Number, "0") }
        let normalized = digits.TrimEnd('0')
        let fractional = point < 0 ? 0 : significand.Length - point - 1
        let power = (exponentAt < 0 ? BigInteger.Zero :
            BigInteger.Parse(raw.AsSpan(exponentAt + 1), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture)) +
            (digits.Length - normalized.Length - fractional)
        let sign = unsignedStart == 1 ? "-" : ""
        return (JsonValueKind.Number, sign + normalized + "e" + power.ToString(CultureInfo.InvariantCulture))
    }
}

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
