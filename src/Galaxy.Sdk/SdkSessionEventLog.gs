package Galaxy.Sdk

import Microsoft.Extensions.Logging
import System
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal class SdkSessionEventLog(logger ILogger) {
    internal const Capacity int32 = 32
    private let queue Channel[(string, Exception)] = Channel.CreateBounded[(string, Exception)](Capacity)
    private var draining int32
    private var dropped int64

    shared {
        private let callbackError Action[ILogger, string, string, Exception?] = LoggerMessage.Define[string, string](
            LogLevel.Error, EventId(5, "SdkSessionEventHandlerFailed"), "SDK {HandlerKind} failed for event {EventType}.")
        private let droppedErrors Action[ILogger, int64, Exception?] = LoggerMessage.Define[int64](
            LogLevel.Error, EventId(6, "SdkBroadcastStartErrorsDropped"),
            "SDK dropped {DroppedCount} broadcast state update errors because the log queue was full.")
    }

    internal func ReportBroadcastStartError(eventType string, error Exception) {
        if !queue.Writer.TryWrite((eventType, error)) { let _ = Interlocked.Increment(ref dropped) }
        Schedule()
    }

    internal func LogCallbackError(kind string, eventType string, error Exception) {
        try { callbackError.Invoke(logger, kind, eventType, error) }
        catch (Exception) { }
    }

    private func Schedule() {
        if Interlocked.CompareExchange(ref draining, 1, 0) == 0 {
            SdkClientConnection.Observe(Task.Run(Drain))
        }
    }

    private func HasPending() bool -> queue.Reader.TryPeek(out _) || Interlocked.CompareExchange(ref dropped, 0L, 0L) != 0L

    private func Drain() {
        try {
            while HasPending() {
                // Report drops even if producers keep the queue nonempty.
                var remaining = Capacity
                while remaining > 0 && queue.Reader.TryRead(out let entry) {
                    LogCallbackError("broadcast start", entry.Item1, entry.Item2)
                    remaining -= 1
                }
                let count = Interlocked.Exchange(ref dropped, 0L)
                if count != 0L {
                    try { droppedErrors.Invoke(logger, count, nil) }
                    catch (Exception) { }
                }
            }
        } finally {
            let _ = Interlocked.Exchange(ref draining, 0)
            // An enqueue can race an empty read while the worker still owns the drain.
            if HasPending() { Schedule() }
        }
    }
}
