package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal shared class HostEventWorkers {
    internal func Start[T](start Func[T]) T {
        if ExecutionContext.IsFlowSuppressed() { return start() }
        using let _ = ExecutionContext.SuppressFlow()
        return start()
    }
}

internal shared class HostEventIsolationIds {
    private let gate object = Object()
    private var last uint32

    internal func Next() uint32 {
        lock gate {
            if last == uint32.MaxValue { throw InvalidOperationException("Host event isolation ids exhausted.") }
            last += 1U
            return last
        }
    }
}

internal class HostEventBus {
    private let gate object = Object()
    private let isolated Dictionary[uint32, EngineHostEvents] = Dictionary[uint32, EngineHostEvents]()
    private var defaultStarted bool = false
    private var processDefault EngineHostEvents? = nil

    internal func Attach(engine EngineScope, captureLogs bool) EngineHostEvents {
        lock gate {
            let origin = HostEventIsolationIds.Next()
            let subscriber = EngineHostEvents(engine, origin, captureLogs)
            if defaultStarted {
                isolated.Add(origin, subscriber)
            } else {
                defaultStarted = true
                processDefault = subscriber
            }
            return subscriber
        }
    }

    internal func Detach(subscriber EngineHostEvents, drain bool) {
        lock gate {
            if Object.ReferenceEquals(processDefault, subscriber) {
                processDefault = nil
            } else if Object.ReferenceEquals(FindByOrigin(subscriber.Origin), subscriber) {
                let _ = isolated.Remove(subscriber.Origin)
            }
        }
        if drain { subscriber.SealForFlush() }
        else { subscriber.Dispose() }
    }

    internal func IsAddressed(subscriber EngineHostEvents) bool {
        lock gate { return IsAddressedLocked(subscriber) }
    }

    internal func TryAddressLog(subscriber EngineHostEvents) bool {
        if !Monitor.TryEnter(gate) { return false }
        try { return IsAddressedLocked(subscriber) } finally { Monitor.Exit(gate) }
    }

    private func IsAddressedLocked(subscriber EngineHostEvents) bool {
        let origin = RuntimeContext.HostEventIsolationId.Current
        if let id = origin {
            return Object.ReferenceEquals(FindByOrigin(id), subscriber)
        }
        if Object.ReferenceEquals(processDefault, subscriber) { return true }
        if isolated.Count == 1 && isolated.TryGetValue(subscriber.Origin, out let only) {
            return Object.ReferenceEquals(only, subscriber)
        }
        return false
    }

    internal func TryPublish(event HostEvent) bool {
        if event.Session != nil {
            throw ArgumentException("Session host events must use session delivery.")
        }
        lock gate {
            if let id = RuntimeContext.HostEventIsolationId.Current {
                return FindByOrigin(id)?.TryPublish(event) ?? false
            }
            var posted = processDefault?.TryPublish(event) ?? false
            if isolated.Count == 1 {
                for subscriber in isolated.Values {
                    posted = subscriber.TryPublish(event) || posted
                }
            }
            return posted
        }
    }

    private func FindByOrigin(origin uint32) EngineHostEvents? {
        if let current = processDefault {
            if current.Origin == origin { return current }
        }
        return isolated.TryGetValue(origin, out let subscriber) ? subscriber : nil
    }
}

internal class EngineHostEvents : IDisposable {
    private let engine EngineScope
    private let wireEventsEnabled bool
    internal let Origin uint32
    private let tasks OwnedTaskScope
    private let pump OwnedTaskHandle
    private let queue Channel[Action] = Channel.CreateUnbounded[Action](
        UnboundedChannelOptions{SingleReader: true, AllowSynchronousContinuations: false})
    private let logs HostLogMailbox?
    internal let SessionLogs SessionLogBridge
    private let completion Task

    internal init(engine EngineScope, origin uint32, captureLogs bool) {
        this.engine = engine
        Origin = origin
        let route = engine.Router.FindOutbound(HostEventWire.Method)
        wireEventsEnabled = route?.EngineHandled == true && route?.Scope == "clientGlobal"
        if captureLogs {
            logs = HostLogMailbox()
        }
        // The pump is infrastructure. RunWork gives each callback its own engine lifetime.
        tasks = OwnedTaskScope()
        pump = HostEventWorkers.Start(() -> tasks.Spawn(PumpAsync))
        SessionLogs = SessionLogBridge(engine, tasks)
        completion = Task.WhenAll(pump.Completion, SessionLogs.Completion)
    }

    internal prop LogRecords ChannelReader[HostLogRecord]? -> logs
    internal prop Completion Task -> completion
    internal prop IsAddressed bool -> engine.Process.HostEvents.IsAddressed(this)
    internal func EnterOrigin() IDisposable -> RuntimeContext.HostEventIsolationId.Push(Origin)
    internal func TryPost(work Action) bool -> IsAddressed && Schedule(work)

    internal func CreateSessionQueue(owner SessionScope) SessionHostEvents {
        if !object.ReferenceEquals(owner.Engine, engine) { throw ArgumentException("Session belongs to another engine.") }
        return SessionHostEvents(owner, Schedule)
    }

    // Scheduling already-admitted work must not depend on the timer or host consumer's origin.
    private func Schedule(work Action) bool -> queue.Writer.TryWrite(work)

    internal func CanPublishKind(kind string) bool -> kind != "log" && wireEventsEnabled

    internal func TryPublish(event HostEvent) bool {
        if event.Session != nil || !CanPublishKind(event.Kind) || !IsAddressed { return false }
        if let owner = event.Engine {
            if !Object.ReferenceEquals(owner, engine) { return false }
        }
        if let connection = event.Connection {
            if !connection.IsHostEventAddressLive || !connection.CanReceiveHostEvents { return false }
        }
        return Schedule(() -> Handoff(event, Prepare(event)))
    }

    internal func Prepare(event HostEvent) ReadOnlyMemory[uint8] -> HostEventWire.Encode(event)

    internal func TryPublishRuntimeLog(sessionId string, safeId string, payload []uint8) bool {
        guard let sink = logs else { return false }
        if !engine.Process.HostEvents.TryAddressLog(this) { return false }
        // Accepted logs belong to the host before the session can close.
        return engine.TryOfferSessionLog(sessionId, sink, safeId, payload)
    }

    private func Handoff(event HostEvent, body ReadOnlyMemory[uint8]) {
        if let connection = event.Connection {
            connection.EnqueueHostEvent(body)
        } else {
            for connection in engine.SnapshotConnections() {
                connection.EnqueueHostEvent(body)
            }
        }
    }

    private func PumpAsync(token CancellationToken) Task {
        using let _ = EnterOrigin()
        return DrainAsync(token)
    }

    private async func DrainAsync(token CancellationToken) Task {
        try {
            while await queue.Reader.WaitToReadAsync(token).ConfigureAwait(false) {
                while queue.Reader.TryRead(out let work) {
                    token.ThrowIfCancellationRequested()
                    RunWork(work)
                }
            }
        } finally {
            let _ = queue.Writer.TryComplete()
            logs?.Complete()
            while queue.Reader.TryRead(out _) { }
        }
    }

    private func RunWork(work Action) {
        using let invocation = engine.EnterWork()
        try {
            work()
        } catch (error Exception) {
            ReportDeliveryFailure(error)
        }
    }

    internal func ReportDeliveryFailure(error Exception) ->
        engine.Process.Logging.ReportDeliveryError("Galaxy.Runtime.Core.HostEvents", error, engine.Clock)

    internal func ReportOutboundFailure(error Exception) ->
        engine.Process.Logging.ReportDeliveryError("Galaxy.Base.Protocol.OutboundFrameWriter", error, engine.Clock)

    internal async func WaitForShutdownAsync(clock TimeProvider) Task {
        // The scope can drain before the continuation that completes the public pump join.
        let joined = Task.WhenAll(tasks.ShutdownAsync(), completion)
        try {
            await joined.WaitAsync(TimeSpan.FromSeconds(30), clock).ConfigureAwait(false)
        } catch (OperationCanceledException) when (joined.IsCanceled) {
            // Normal scope shutdown can cancel either pump while it waits for input.
        }
    }

    internal func SealForFlush() {
        let _ = queue.Writer.TryComplete()
        SessionLogs.Seal()
    }

    internal func DrainPendingAsync(token CancellationToken) Task {
        let barrier = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        if Schedule(() -> barrier.SetResult()) { return barrier.Task.WaitAsync(token) }
        return pump.Completion.WaitAsync(token)
    }

    internal func FlushAsync(timeout TimeSpan, clock TimeProvider) Task {
        SealForFlush()
        return Completion.WaitAsync(timeout, clock)
    }

    public func Dispose() {
        SealForFlush()
        tasks.Dispose()
    }
}
