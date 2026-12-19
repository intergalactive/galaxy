package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import System.Text.Json
import Galaxy.Contracts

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

    internal func Detach(subscriber EngineHostEvents) {
        lock gate {
            if Object.ReferenceEquals(processDefault, subscriber) {
                processDefault = nil
            } else if Object.ReferenceEquals(FindByOrigin(subscriber.Origin), subscriber) {
                let _ = isolated.Remove(subscriber.Origin)
            }
        }
        subscriber.Dispose()
    }

    internal func IsAddressed(subscriber EngineHostEvents) bool {
        lock gate {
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
    private let logs Channel[HostLogRecord]?

    internal init(engine EngineScope, origin uint32, captureLogs bool) {
        this.engine = engine
        Origin = origin
        let route = engine.Router.FindOutbound(HostEventWire.Method)
        wireEventsEnabled = route?.EngineHandled == true && route?.Scope == "clientGlobal"
        if captureLogs {
            logs = Channel.CreateBounded[HostLogRecord](BoundedChannelOptions(256))
        }
        tasks = engine.CreateOwnedTaskScope()
        pump = HostEventWorkers.Start(() -> tasks.Spawn(PumpAsync))
    }

    internal prop LogRecords ChannelReader[HostLogRecord]? -> logs?.Reader
    internal prop Completion Task -> pump.Completion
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

    internal func TryPublishRuntimeLog(sessionId string, safeId string, payload JsonElement) bool {
        guard let sink = logs else { return false }
        if !IsAddressed { return false }
        let session = engine.FindSession(sessionId)
        if session == nil || session.IsClosing || session.CallerCancellation.IsCancellationRequested { return false }
        return sink.Writer.TryWrite(HostLogRecord("log", payload, HostEventScope{Type: "session", SessionId: safeId}))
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
            let _ = logs?.Writer.TryComplete()
            while queue.Reader.TryRead(out _) { }
        }
    }

    private func RunWork(work Action) {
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

    internal func WaitForShutdownAsync(clock TimeProvider) Task ->
        tasks.ShutdownAsync(TimeSpan.FromSeconds(30), clock)

    public func Dispose() {
        let _ = queue.Writer.TryComplete()
        tasks.Dispose()
    }
}
