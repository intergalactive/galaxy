package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import System
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal data class SessionLogNotice(Level RuntimeLogLevel, Message string, AgentId string?, Persist bool)

internal sealed class SessionLogBridge {
    internal const Category string = "log"

    private let engine EngineScope
    private let pending Channel[(LiveSession, SessionLogNotice)] = Channel.CreateBounded[(LiveSession, SessionLogNotice)](
        BoundedChannelOptions(64){SingleReader: true, AllowSynchronousContinuations: false})
    internal let Completion Task

    internal init(engine EngineScope, tasks OwnedTaskScope) {
        this.engine = engine
        let pump = HostEventWorkers.Start(() -> tasks.Spawn(DrainAsync))
        Completion = pump.Completion
    }

    internal func TryOffer(route LiveSession, notice SessionLogNotice) bool ->
        2L * (int64(notice.Message.Length) + (notice.AgentId?.Length ?? 0)) <= HostLogMailbox.RecordBytes &&
            pending.Writer.TryWrite((route, notice))

    internal func Seal() { let _ = pending.Writer.TryComplete() }

    private async func DrainAsync(token CancellationToken) Task {
        try {
            while await pending.Reader.WaitToReadAsync(token).ConfigureAwait(false) {
                while pending.Reader.TryRead(out let item) {
                    token.ThrowIfCancellationRequested()
                    await PublishAsync(item.Item1, item.Item2, token).ConfigureAwait(false)
                }
            }
        } finally {
            Seal()
            while pending.Reader.TryRead(out _) { engine.Process.Logging.Drop() }
        }
    }

    private async func PublishAsync(route LiveSession, notice SessionLogNotice, token CancellationToken) Task {
        using let work = engine.EnterWork()
        try {
            let builder SessionEventBuilder = switch notice.Level {
                case RuntimeLogLevel.Error: SessionErrorEventBuilder(SessionErrorType(Category), notice.Message)
                case RuntimeLogLevel.Warn: SessionWarningEventBuilder(SessionWarningType(Category), notice.Message)
                default: SessionInfoEventBuilder(SessionInfoType(Category), notice.Message)
            }
            let emission = EventEmission(builder.EventType, builder.BuildRawData(), !notice.Persist, notice.AgentId)
            let result = await route.Events.EmitFromBridgeAsync(route.Key.Id, emission, token).ConfigureAwait(false)
            if result == nil { engine.Process.Logging.Drop() }
        } catch (Exception) {
            // Drop rather than logging this failure back into the bridge.
            engine.Process.Logging.Drop()
        }
    }
}
