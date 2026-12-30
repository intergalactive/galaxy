package Galaxy.Runtime.Core

// Memory-only lifecycles. Lane membership carries the state: the FIFO, the reservation, the immediate lane and
// the in-flight steering display.
internal enum QueueItemState { Admitted, Popped, Processing, Completed, NotProcessed, Withdrawn, Cleared }
internal enum SteeringEntryState { Buffered, InFlight, Consumed, Salvaged }

internal shared class QueueStateMachines {
    internal func CanMove(from QueueItemState, to QueueItemState) bool -> switch from {
        case QueueItemState.Admitted: to is (QueueItemState.Popped or QueueItemState.Withdrawn or QueueItemState.Cleared)
        case QueueItemState.Popped: to is (QueueItemState.Processing or QueueItemState.Cleared)
        case QueueItemState.Processing:
            to is (QueueItemState.Completed or QueueItemState.NotProcessed or QueueItemState.Withdrawn or QueueItemState.Cleared)
        // A declined item is restored at its original position.
        case QueueItemState.NotProcessed: to == QueueItemState.Admitted
        default: false
    }

    internal func CanMove(from SteeringEntryState, to SteeringEntryState) bool -> switch from {
        case SteeringEntryState.Buffered: to is (SteeringEntryState.InFlight or SteeringEntryState.Salvaged)
        case SteeringEntryState.InFlight: to == SteeringEntryState.Consumed
        default: false
    }

    // A salvaged entry re-enters the FIFO as an admitted queue item.
    internal func Salvage(from SteeringEntryState) QueueItemState? ->
        if CanMove(from, SteeringEntryState.Salvaged) { QueueItemState.Admitted } else { nil }
}
