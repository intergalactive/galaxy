package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal class HostEventBus {
    private let gate object = Object()
    private let isolated Dictionary[uint32, EngineHostEvents] = Dictionary[uint32, EngineHostEvents]()
    private var lastIsolationId uint32 = 0U
    private var defaultStarted bool = false
    private var processDefault EngineHostEvents? = nil

    internal func Attach(engine EngineScope, clock TimeProvider, captureLogs bool) EngineHostEvents {
        lock gate {
            var origin uint32? = nil
            if defaultStarted {
                if lastIsolationId == uint32.MaxValue {
                    throw InvalidOperationException("Host event isolation ids exhausted.")
                }
                lastIsolationId += 1U
                origin = lastIsolationId
            }
            let subscriber = EngineHostEvents(engine, origin, clock, captureLogs)
            if let id = origin {
                isolated.Add(id, subscriber)
            } else {
                defaultStarted = true
                processDefault = subscriber
            }
            return subscriber
        }
    }

    internal func Detach(subscriber EngineHostEvents) {
        lock gate {
            if let id = subscriber.Origin {
                if isolated.TryGetValue(id, out let current) && Object.ReferenceEquals(current, subscriber) {
                    let _ = isolated.Remove(id)
                }
            } else if Object.ReferenceEquals(processDefault, subscriber) {
                processDefault = nil
            }
        }
        subscriber.Dispose()
    }

    internal func IsAddressed(subscriber EngineHostEvents) bool {
        lock gate {
            let origin = RuntimeContext.HostEventIsolationId.Current
            if let id = origin {
                return isolated.TryGetValue(id, out let current) && Object.ReferenceEquals(current, subscriber)
            }
            if Object.ReferenceEquals(processDefault, subscriber) { return true }
            if isolated.Count == 1 && subscriber.Origin != nil &&
               isolated.TryGetValue(subscriber.Origin.Value, out let only) {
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
                return isolated.TryGetValue(id, out let subscriber) && subscriber.TryPublish(event)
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
}

internal class EngineHostEvents : IDisposable {
    private let engine EngineScope
    internal let Origin uint32?
    private let tasks OwnedTaskScope
    private let pump OwnedTaskHandle
    private let queue Channel[Action] = Channel.CreateUnbounded[Action](
        UnboundedChannelOptions{SingleReader: true, AllowSynchronousContinuations: false})
    private let logs Channel[HostEvent]?

    internal init(engine EngineScope, origin uint32?, clock TimeProvider, captureLogs bool) {
        this.engine = engine
        Origin = origin
        if captureLogs {
            logs = Channel.CreateUnbounded[HostEvent](UnboundedChannelOptions{AllowSynchronousContinuations: false})
        }
        tasks = OwnedTaskScope(clock, CancellationToken.None)
        pump = tasks.Spawn(PumpAsync)
    }

    internal prop LogRecords ChannelReader[HostEvent]? -> logs?.Reader
    internal prop Completion Task -> pump.Completion
    internal func EnterOrigin() IDisposable -> RuntimeContext.HostEventIsolationId.Push(Origin)
    internal func TryPost(work Action) bool -> queue.Writer.TryWrite(work)

    internal func TryPublish(event HostEvent) bool {
        if let owner = event.Engine {
            if !Object.ReferenceEquals(owner, engine) { return false }
        }
        return TryPost(() -> Handoff(event, Prepare(event)))
    }

    internal func Prepare(event HostEvent) ReadOnlyMemory[uint8] ->
        if event.Kind == "log" { ReadOnlyMemory[uint8].Empty } else { HostEventWire.Encode(event) }

    internal func TryHandoffLog(event HostEvent) bool -> logs?.Writer.TryWrite(event) ?? true

    internal func Handoff(event HostEvent, body ReadOnlyMemory[uint8]) {
        if event.Kind == "log" {
            let _ = TryHandoffLog(event)
            return
        }
        if let connection = event.Connection {
            connection.EnqueueHostEvent(body)
        } else {
            for connection in engine.Process.SnapshotConnections(engine) {
                connection.EnqueueHostEvent(body)
            }
        }
    }

    private async func PumpAsync(token CancellationToken) Task {
        using let _ = EnterOrigin()
        try {
            while await queue.Reader.WaitToReadAsync(token).ConfigureAwait(false) {
                while queue.Reader.TryRead(out let work) {
                    token.ThrowIfCancellationRequested()
                    work()
                }
            }
        } finally {
            let _ = queue.Writer.TryComplete()
            let _ = logs?.Writer.TryComplete()
            while queue.Reader.TryRead(out _) { }
        }
    }

    internal func WaitForShutdownAsync() Task -> tasks.ShutdownAsync(TimeSpan.FromSeconds(30))

    public func Dispose() {
        let _ = queue.Writer.TryComplete()
        tasks.Dispose()
    }
}
