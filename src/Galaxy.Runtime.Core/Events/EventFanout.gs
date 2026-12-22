package Galaxy.Runtime.Core.Events

import System
import System.Collections.Generic
import System.Threading.Channels

internal class EventSubscription(owner EventFanout, after int64, filter EventFilter?) : IDisposable {
    private let queue Channel[RecordedSessionEvent] = Channel.CreateUnbounded[RecordedSessionEvent](
        UnboundedChannelOptions{AllowSynchronousContinuations: false})
    internal prop Reader ChannelReader[RecordedSessionEvent] -> queue.Reader

    internal func Offer(record RecordedSessionEvent) {
        if record.Ordinal > after && (filter?.Matches(record) ?? true) {
            let _ = queue.Writer.TryWrite(record)
        }
    }

    internal func Close() { let _ = queue.Writer.TryComplete() }
    public func Dispose() -> owner.Remove(this)
}

internal class EventFanout {
    private let gate object = Object()
    private let subscriptions List[EventSubscription] = List[EventSubscription]()
    private var closed bool

    internal func Subscribe(after int64, filter EventFilter?) EventSubscription {
        let subscription = EventSubscription(this, after, filter)
        lock gate {
            if closed { throw ObjectDisposedException(nameof(EventFanout)) }
            subscriptions.Add(subscription)
        }
        return subscription
    }

    internal func Offer(record RecordedSessionEvent) int32 {
        var maximum = 0
        lock gate {
            for subscription in subscriptions {
                subscription.Offer(record)
                maximum = Math.Max(maximum, subscription.Reader.Count)
            }
        }
        return maximum
    }

    internal func Remove(subscription EventSubscription) {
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
