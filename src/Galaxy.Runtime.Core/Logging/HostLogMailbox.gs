package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import Galaxy.Contracts
import System
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal class HostLogMailbox : ChannelReader[HostLogRecord] {
    internal const RecordBytes int32 = 64 * 1024
    private const QueueBytes int32 = 1024 * 1024
    private let queue Channel[(HostLogRecord, int32)] =
        Channel.CreateBounded[(HostLogRecord, int32)](BoundedChannelOptions(256))
    private var queuedBytes int64

    internal func TryOffer(sessionId string, payload []uint8) bool {
        let size = payload.Length + 2 * sessionId.Length
        if size > RecordBytes { return false }
        if Interlocked.Add(ref queuedBytes, size) <= QueueBytes {
            try {
                let record = HostLogRecord("log", JsonElement.Parse(payload.AsSpan(),
                    JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth}),
                    HostEventScope{Type: "session", SessionId: sessionId})
                if queue.Writer.TryWrite((record, size)) { return true }
            } catch (Exception) {}
        }
        let _ = Interlocked.Add(ref queuedBytes, -size)
        return false
    }

    internal func Complete() { let _ = queue.Writer.TryComplete() }

    public override prop Completion Task -> queue.Reader.Completion

    public override func WaitToReadAsync(token CancellationToken = default(CancellationToken)) ValueTask[bool] ->
        queue.Reader.WaitToReadAsync(token)

    public override func TryRead(out record HostLogRecord?) bool {
        record = nil
        if !queue.Reader.TryRead(out let item) { return false }
        let _ = Interlocked.Add(ref queuedBytes, -item.Item2)
        record = item.Item1
        return true
    }
}
