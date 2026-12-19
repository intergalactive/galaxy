package Galaxy.Sdk

import Microsoft.Extensions.Logging
import System
import System.Collections.Generic
import System.Diagnostics
import System.Threading

internal class SdkDispatchTiming {
    private let logger ILogger
    private let gate object = Object()
    private let queued Queue[SdkTimingRecord] = Queue[SdkTimingRecord](8)
    private var draining bool

    internal init(logger ILogger) { this.logger = logger }

    shared {
        private let outbound Action[ILogger, float64, Exception?] = LoggerMessage.Define[float64](LogLevel.Debug, EventId(1, "SdkOutboundDispatch"),
            "SDK outbound dispatch elapsed {ElapsedMilliseconds} ms.")
        private let inbound Action[ILogger, float64, Exception?] = LoggerMessage.Define[float64](LogLevel.Debug, EventId(2, "SdkInboundDispatch"),
            "SDK inbound dispatch elapsed {ElapsedMilliseconds} ms.")

        internal func Start() int64 -> Stopwatch.GetTimestamp()
    }

    internal func Record(start int64, isInbound bool) {
        let elapsed = float64(Stopwatch.GetTimestamp() - start) * 1000.0 / float64(Stopwatch.Frequency)
        lock gate {
            if queued.Count == 8 { return }
            queued.Enqueue(SdkTimingRecord(elapsed, isInbound))
            if draining { return }
            draining = true
        }
        // The worker does not inherit caller context or hold the engine alive.
        if !ThreadPool.UnsafeQueueUserWorkItem(_ -> Drain(), nil) {
            lock gate {
                queued.Clear()
                draining = false
            }
        }
    }

    private func Drain() {
        for {
            var record SdkTimingRecord
            lock gate {
                if queued.Count == 0 {
                    draining = false
                    return
                }
                record = queued.Dequeue()
            }
            let write = record.IsInbound ? inbound : outbound
            // A provider can throw from either IsEnabled or Log.
            try { write.Invoke(logger, record.ElapsedMilliseconds, nil) }
            catch (Exception) { }
        }
    }
}

internal data class SdkTimingRecord(ElapsedMilliseconds float64, IsInbound bool)
