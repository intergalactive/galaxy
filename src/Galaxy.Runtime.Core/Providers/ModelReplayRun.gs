package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Configuration
import Galaxy.Contracts
import Galaxy.Runtime.Core
import System
import System.Buffers
import System.Collections.Generic
import System.Text.Json
import System.Threading

internal sealed class ReplayDecisionTag(clientTurnId string) {
    internal let ClientTurnId string = clientTurnId
    private var sent int32

    internal func TrySignal() bool -> Interlocked.Exchange(ref sent, 1) == 0
}

// The report state of one `--replay` engine (16 §12.5.2). `replay.finish` freezes it.
internal sealed class ModelReplayRun {
    private let gate object = Object()
    private let mode string
    private let file string
    private let positions int32
    private let used HashSet[(int32, int32)] = HashSet[(int32, int32)]()
    private let misses List[ReplayMiss] = List[ReplayMiss]()
    private let watchers List[DecisionWatch] = List[DecisionWatch]()
    private var matched int64
    private var refused int64
    private var report JsonElement? = nil
    private var finished bool

    internal init(launch LaunchConfiguration) {
        mode = launch.ReplayMode.ToString().ToLowerInvariant()
        file = launch.ReplayRecordingPath ?? ""
        positions = CountPositions(launch)
    }

    internal prop Finished bool -> Volatile.Read(in finished)

    internal func WatchDecision(connection ConnectionScope, sessionId string, clientTurnId string?) IDisposable? {
        if clientTurnId == nil || connection.IsDirect { return nil }
        lock gate {
            if finished { return nil }
            let watch = DecisionWatch(this, connection, sessionId, clientTurnId)
            watchers.Add(watch)
            return watch
        }
    }

    internal func NotifyDecision(context TurnAttemptContext) {
        let sessionId = context.Origin?.SessionId
        let tag = context.ReplayDecision
        if sessionId == nil || tag == nil || !tag.TrySignal() { return }
        let clientTurnId = tag.ClientTurnId
        var recipient ConnectionScope? = nil
        lock gate {
            for i in 0 ... watchers.Count {
                let watch = watchers[i]
                if watch.SessionId == sessionId && watch.ClientTurnId == clientTurnId {
                    recipient = watch.Connection
                    watchers.RemoveAt(i)
                    break
                }
            }
        }
        if let connection = recipient {
            let body = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(body)
            writer.WriteStartObject()
            writer.WriteString("jsonrpc", "2.0")
            writer.WriteString("method", "replay.decision")
            writer.WriteStartObject("params")
            writer.WriteString("sessionId", sessionId)
            writer.WriteString("clientTurnId", clientTurnId)
            writer.WriteEndObject()
            writer.WriteEndObject()
            writer.Flush()
            connection.EnqueueReplayDecision(body.WrittenMemory)
        }
    }

    private sealed class DecisionWatch(run ModelReplayRun, connection ConnectionScope, sessionId string,
                                       clientTurnId string) : IDisposable {
        internal let Connection ConnectionScope = connection
        internal let SessionId string = sessionId
        internal let ClientTurnId string = clientTurnId

        public func Dispose() {
            lock run.gate { let _ = run.watchers.Remove(this) }
        }
    }

    // Counts each selected answer for `matched`, but marks its position only once for `unused`.
    internal func RecordAnswer(conversation int32, position int32) bool {
        lock gate {
            if finished { return false }
            matched++
            if conversation >= 0 { let _ = used.Add((conversation, position)) }
            return true
        }
    }

    internal func RecordMiss(request ModelReplayRequest, reply ModelReplayReply?) bool {
        let miss = ReplayMiss{
            SessionId: request.SessionId,
            AgentId: request.AgentId,
            InteractionType: if string.IsNullOrEmpty(request.InteractionType) { nil } else { request.InteractionType },
            Wire: request.Wire,
            Messages: int64(reply?.MissMessages ?? 0),
            Closest: if let closest = reply?.MissClosest {
                ReplayClosest{
                    Conversation: int64(closest.Conversation),
                    Position: int64(closest.Position),
                    Expected: closest.Expected ?? JsonElement.Parse("null"),
                    Actual: closest.Actual ?? JsonElement.Parse("null")
                }
            } else { nil }
        }
        lock gate {
            if finished { return false }
            misses.Add(miss)
            return true
        }
    }

    internal func RecordRefused() bool {
        lock gate {
            if finished { return false }
            refused++
            return true
        }
    }

    internal func Finish() JsonElement {
        lock gate {
            if let frozen = report { return frozen }
            let result = ReplayFinishResult{
                Mode: mode,
                File: file,
                Matched: matched,
                Scripted: 0,
                Captured: 0,
                Refused: refused,
                Misses: List[ReplayMiss](misses),
                Stale: List[ReplayStale](),
                Unused: int64(positions - used.Count),
                Written: false
            }
            let frozen = JsonSerializer.SerializeToElement(result, RpcJsonContext.Default.ReplayFinishResult)
            report = frozen
            Volatile.Write(ref finished, true)
            return frozen
        }
    }

    shared {
        // Each recorded assistant reply is one position; a terminal error or hold adds one more.
        private func CountPositions(launch LaunchConfiguration) int32 {
            guard let index = launch.ReplayIndex else { return 0 }
            var count = 0
            for conversation in index.Recording.Conversations {
                for message in conversation.Messages {
                    if message.Role == Galaxy.Base.Replay.RecordedRole.Assistant { count++ }
                }
                if conversation.Error != nil || conversation.Hold { count++ }
            }
            return count
        }
    }
}
