package Galaxy.Runtime.Core.Events

import System
import System.Collections.Generic
import System.Threading.Channels

internal class EventSubscription(owner EventFanout) : IDisposable {
    internal let Queue Channel[RecordedSessionEvent] = Channel.CreateUnbounded[RecordedSessionEvent](
        UnboundedChannelOptions{AllowSynchronousContinuations: false})
    internal prop Reader ChannelReader[RecordedSessionEvent] -> Queue.Reader
    public func Dispose() -> owner.Remove(this)
}

internal class EventFanout {
    private let gate object = Object()
    private let subscriptions List[EventSubscription] = List[EventSubscription]()
    private var closed bool

    internal func Subscribe() EventSubscription {
        let subscription = EventSubscription(this)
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
                let _ = subscription.Queue.Writer.TryWrite(record)
                maximum = Math.Max(maximum, subscription.Reader.Count)
            }
        }
        return maximum
    }

    internal func Remove(subscription EventSubscription) {
        lock gate {
            if subscriptions.Remove(subscription) { let _ = subscription.Queue.Writer.TryComplete() }
        }
    }

    internal func Close() {
        lock gate {
            closed = true
            for subscription in subscriptions { let _ = subscription.Queue.Writer.TryComplete() }
            subscriptions.Clear()
        }
    }
}
