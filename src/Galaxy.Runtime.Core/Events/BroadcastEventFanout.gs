package Galaxy.Runtime.Core.Events

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal class BroadcastLagException(skippedCount int64)
    : InvalidOperationException("Broadcast subscriber skipped $skippedCount event(s).") {
    internal let SkippedCount int64 = skippedCount
}

internal class BroadcastEventSubscription(owner BroadcastEventFanout, gate object) : IDisposable {
    private let queue Channel[RecordedSessionEvent] =
        Channel.CreateBounded[RecordedSessionEvent](EventCoreLimits.BroadcastCapacity)
    private var skipped int64

    // The fanout holds the same gate as the reader, so loss is reported before
    // the reader can consume any of the retained suffix.
    internal func Offer(record RecordedSessionEvent) {
        if !queue.Writer.TryWrite(record) {
            let _ = queue.Reader.TryRead(out _)
            skipped++
            let _ = queue.Writer.TryWrite(record)
        }
    }

    internal func TryRead(out record RecordedSessionEvent?) bool {
        lock gate {
            if skipped != 0L {
                let count = skipped
                skipped = 0L
                throw BroadcastLagException(count)
            }
            return queue.Reader.TryRead(out record)
        }
    }

    internal async func ReadAsync(token CancellationToken = default(CancellationToken)) Task[RecordedSessionEvent] {
        while await queue.Reader.WaitToReadAsync(token).ConfigureAwait(false) {
            if TryRead(out let record) { return record!! }
        }
        throw ChannelClosedException()
    }

    internal func Close() { let _ = queue.Writer.TryComplete() }
    public func Dispose() -> owner.Remove(this)
}

internal class BroadcastEventFanout {
    private let gate object = Object()
    private let subscriptions List[BroadcastEventSubscription] = List[BroadcastEventSubscription]()
    private var closed bool

    internal func Subscribe() BroadcastEventSubscription {
        lock gate {
            if closed { throw ObjectDisposedException(nameof(BroadcastEventFanout)) }
            let subscription = BroadcastEventSubscription(this, gate)
            subscriptions.Add(subscription)
            return subscription
        }
    }

    internal func Offer(record RecordedSessionEvent) {
        lock gate {
            for subscription in subscriptions { subscription.Offer(record) }
        }
    }

    internal func Remove(subscription BroadcastEventSubscription) {
        lock gate {
            if subscriptions.Remove(subscription) { subscription.Close() }
        }
    }

    internal func Close() {
        lock gate {
            closed = true
            for subscription in subscriptions { subscription.Close() }
            subscriptions.Clear()
        }
    }
}
