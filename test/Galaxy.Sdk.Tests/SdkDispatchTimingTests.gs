package Galaxy.Sdk.Tests

import Galaxy.Base.Protocol
import Galaxy.Sdk
import Microsoft.Extensions.Logging
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class SdkDispatchTimingTests {
    @Fact
    public async func SlowLoggerDoesNotDelayAResultOrConnectionClose() Task {
        let entered = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let logger = TimingLog(beforeLog: () -> {
            let _ = entered.TrySetResult(true)
            let _ = release.Task.GetAwaiter().GetResult()
        })
        let peer = RequestPeer(FramingKind.ContentLength, logger: logger)
        try {
            let outbound = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let request = await peer.ReadAsync()
            await peer.ReplyAsync(request.GetProperty("id").GetRawText(), "\"result\":true")
            await entered.Task.WaitAsync(peer.Deadline)
            Assert.True((await outbound.WaitAsync(peer.Deadline)).GetBoolean())
            peer.CloseReplies()
            await peer.Completion.WaitAsync(peer.Deadline)
            Assert.False(logger.Outbound.Task.IsCompleted)
        } finally {
            let _ = release.TrySetResult(true)
            await peer.FinishAsync()
        }
    }

    @Fact
    public async func DebugDispatchRecordsContainOnlySafeTimingMetadata() Task {
        let canary = "synthetic-token-canary"
        let logger = TimingLog()
        let resolve Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?] = (method, _) -> _ -> {
            throw InvalidOperationException(method)
        }
        let peer = RequestPeer(FramingKind.Ndjson, resolveCallback: resolve, logger: logger)
        try {
            let connect = peer.Requests.CallAsync("connect", JsonElement.Parse("{\"token\":\"" + canary + "\"}"), CancellationToken.None)
            let request = await peer.ReadAsync()
            Assert.Equal(canary, request.GetProperty("params").GetProperty("token").GetString())
            await peer.ReplyAsync(request.GetProperty("id").GetRawText(),
                "\"error\":{\"code\":-32602,\"message\":\"" + canary + "\",\"data\":{\"token\":\"" + canary + "\"}}")
            let _ = await Assert.ThrowsAsync[GalaxyRpcException](() -> connect.WaitAsync(peer.Deadline))
            let outbound = await logger.Outbound.Task.WaitAsync(peer.Deadline)

            await peer.ReplyAsync("\"" + canary + "\"", "\"method\":\"" + canary + "\",\"params\":{\"token\":\"" + canary + "\"}")
            let callback = await peer.ReadAsync()
            Assert.Equal(-32603, callback.GetProperty("error").GetProperty("code").GetInt32())
            let inbound = await logger.Inbound.Task.WaitAsync(peer.Deadline)
            VerifyRecord(outbound, "SdkOutboundDispatch", "SDK outbound dispatch elapsed {ElapsedMilliseconds} ms.", canary)
            VerifyRecord(inbound, "SdkInboundDispatch", "SDK inbound dispatch elapsed {ElapsedMilliseconds} ms.", canary)
        } finally { await peer.FinishAsync() }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func LoggerExceptionsDoNotDisruptDispatchOrPendingCalls(failIsEnabled bool) Task {
        let logger = TimingLog(true, failIsEnabled)
        let resolve Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?] =
            (_, _) -> _ -> Task.FromResult(JsonElement.Parse("true"))
        let peer = RequestPeer(FramingKind.ContentLength, resolveCallback: resolve, logger: logger)
        try {
            let outbound = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let id = (await peer.ReadAsync()).GetProperty("id").GetRawText()
            await peer.ReplyAsync(id, "\"method\":\"model.resolve\"")
            Assert.True((await peer.ReadAsync()).GetProperty("result").GetBoolean())
            await peer.ReplyAsync(id, "\"result\":true")
            Assert.True((await outbound.WaitAsync(peer.Deadline)).GetBoolean())
            await logger.FailedTwice.Task.WaitAsync(peer.Deadline)
        } finally { await peer.FinishAsync() }
    }

    private func VerifyRecord(record TimingRecord, name string, template string, canary string) {
        Assert.Equal(LogLevel.Debug, record.Level)
        Assert.Equal(name, record.Event.Name)
        Assert.Null(record.Error)
        Assert.DoesNotContain(canary, record.Message)
        let fields = Assert.IsAssignableFrom[IReadOnlyList[KeyValuePair[string, object?]]](record.State)
        Assert.Equal(2, fields.Count)
        Assert.Equal("ElapsedMilliseconds", fields[0].Key)
        let elapsed = Assert.IsType[float64](fields[0].Value)
        Assert.True(float64.IsFinite(elapsed) && elapsed >= 0.0)
        Assert.Equal("{OriginalFormat}", fields[1].Key)
        Assert.Equal(template, Assert.IsType[string](fields[1].Value))
    }
}

internal data class TimingRecord(Level LogLevel, Event EventId, State object?, Error Exception?, Message string)

internal class TimingLog : ILogger {
    internal let Outbound TaskCompletionSource[TimingRecord] = TaskCompletionSource[TimingRecord](TaskCreationOptions.RunContinuationsAsynchronously)
    internal let Inbound TaskCompletionSource[TimingRecord] = TaskCompletionSource[TimingRecord](TaskCreationOptions.RunContinuationsAsynchronously)
    internal let FailedTwice TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let fail bool
    private let failIsEnabled bool
    private let beforeLog Action?
    private var failures int32

    internal init(fail bool = false, failIsEnabled bool = false, beforeLog Action? = nil) {
        this.fail = fail
        this.failIsEnabled = failIsEnabled
        this.beforeLog = beforeLog
    }

    public func BeginScope[TState](state TState) IDisposable? -> nil

    public func IsEnabled(level LogLevel) bool {
        if fail && failIsEnabled { Reject() }
        return level == LogLevel.Debug
    }

    public func Log[TState](level LogLevel, id EventId, state TState, error Exception?, formatter Func[TState, Exception?, string]) {
        if fail { Reject() }
        beforeLog?.Invoke()
        let record = TimingRecord(level, id, state, error, formatter.Invoke(state, error))
        if id.Name == "SdkOutboundDispatch" { let _ = Outbound.TrySetResult(record) }
        else if id.Name == "SdkInboundDispatch" { let _ = Inbound.TrySetResult(record) }
    }

    private func Reject() {
        if Interlocked.Increment(ref failures) == 2 { let _ = FailedTwice.TrySetResult(true) }
        throw InvalidOperationException("Synthetic logger failure")
    }
}
