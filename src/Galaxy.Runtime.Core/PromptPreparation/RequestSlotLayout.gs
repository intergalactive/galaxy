package Galaxy.Runtime.Core.PromptPreparation

import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Immutable

// Names are the request preview and trajectory spellings, not provider fields.
internal enum RequestSlot { A, B, C, D1, D2, D3, D4, D5, D5N, E, P, F1, F2, F3, G1, G2, G3 }

internal sealed class RequestSlotLayout {
    private let messages ImmutableList[CanonicalMessage].Builder = ImmutableList.CreateBuilder[CanonicalMessage]()
    private var lastSlot RequestSlot = RequestSlot.A

    shared {
        internal let Slots ImmutableArray[RequestSlot] = ImmutableArray.CreateRange(Enum.GetValues[RequestSlot]())
    }

    internal func Add(slot RequestSlot, message CanonicalMessage) {
        if int32(slot) < int32(lastSlot) {
            throw InvalidOperationException("Request slots must be appended in order.")
        }
        if slot is not (RequestSlot.A or RequestSlot.C or RequestSlot.D1 or RequestSlot.D5 or
            RequestSlot.E or RequestSlot.P or RequestSlot.F1) {
            throw InvalidOperationException("This request slot is reserved.")
        }
        lastSlot = slot
        messages.Add(if message.Slot is RequestSlot current && current == slot { message } else { message with { Slot = slot } })
    }

    internal func Build() ImmutableList[CanonicalMessage] -> messages.ToImmutable()
}
