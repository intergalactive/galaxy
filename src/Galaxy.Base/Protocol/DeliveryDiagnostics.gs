package Galaxy.Base.Protocol

import System
import System.Diagnostics
import System.Linq
import System.Reflection
import System.Threading
import System.Threading.Channels

public shared class DeliveryDiagnostics {
    private let queue Channel[(string, string)] = Channel.CreateBounded[(string, string)](BoundedChannelOptions(32))
    private let traceSource Lazy[TraceSource] = Lazy[TraceSource](CreateTraceSource)
    private var draining int32 = 0
    private var dropped int64 = 0L

    public prop DroppedCount int64 -> Volatile.Read(in dropped)

    public func Report(source string, error Exception) {
        if !queue.Writer.TryWrite((source, error.GetType().Name)) {
            let _ = Interlocked.Increment(ref dropped)
            return
        }
        Schedule()
    }

    private func Schedule() {
        if Interlocked.CompareExchange(ref draining, 1, 0) == 0 {
            let _ = ThreadPool.UnsafeQueueUserWorkItem((_ object?) -> Drain(), nil)
        }
    }

    private func Drain() {
        try {
            while queue.Reader.TryRead(out let record) {
                Emit(record.Item1, record.Item2)
            }
        } finally {
            Volatile.Write(ref draining, 0)
            // A producer can publish between the empty read and releasing the worker.
            if queue.Reader.TryPeek(out _) { Schedule() }
        }
    }

    private func Emit(source string, errorType string) {
        try {
            traceSource.Value.TraceEvent(TraceEventType.Error, 0, "$source: Delivery failed ($errorType).")
        } catch (Exception) {
            // Trace configuration changes must not stop the worker.
        }
    }

    private func CreateTraceSource() TraceSource {
        // TraceSource and Trace share the framework's global dispatch lock.
        let source = TraceSource("Galaxy.Delivery", SourceLevels.Error)
        source.Listeners.Clear()
        let applicationName = Assembly.GetEntryAssembly()?.GetName().Name ?? String.Empty
        let _ = source.Listeners.Add(IsolatedListeners(applicationName))
        return source
    }

    private class IsolatedListeners(applicationName string) : TraceListener {
        public override func Write(message string?) { }
        public override func WriteLine(message string?) { }

        public override func TraceEvent(cache TraceEventCache?, source string, eventType TraceEventType, id int32, message string?) {
            let globalLock = Trace.UseGlobalLock
            let autoFlush = Trace.AutoFlush
            let listeners = Trace.Listeners.Cast[TraceListener]().ToArray()
            for listener in listeners {
                try {
                    if globalLock || listener.IsThreadSafe {
                        Forward(listener, cache, eventType, id, message, autoFlush)
                    } else {
                        lock listener { Forward(listener, cache, eventType, id, message, autoFlush) }
                    }
                } catch (Exception) {
                    // This listener must not suppress healthy listeners for the same record.
                }
            }
        }

        private func Forward(listener TraceListener, cache TraceEventCache?, eventType TraceEventType,
                             id int32, message string?, autoFlush bool) {
            listener.TraceEvent(cache, applicationName, eventType, id, message)
            if autoFlush { listener.Flush() }
        }
    }
}
