package Galaxy.Sdk

import System.Threading

internal class SdkStopEscalation {
    internal let Signal CancellationTokenSource = CancellationTokenSource()
    internal prop Token CancellationToken -> Signal.Token
    internal prop Requested bool -> Interlocked.CompareExchange(ref requested, 0, 0) != 0
    private var requested int32
    private var claimed int32

    internal func Request() bool -> Interlocked.Exchange(ref requested, 1) == 0
    internal func TryClaim() bool -> Requested && Interlocked.Exchange(ref claimed, 1) == 0
}
