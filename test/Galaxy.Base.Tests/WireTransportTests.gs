package Galaxy.Base.Tests

import Galaxy.Base.Network
import Galaxy.Base.Strings
import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Globalization
import System.Linq
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

public class WireTransportTests {
    @Fact
    public func SseIsInvariantAtEveryChunkBoundary() {
        let bytes = Encoding.UTF8.GetBytes("\ufeff:keep-alive\r\nevent: delta\r\ndata: café 🚀\r\ndata: exact\r\n\r\ndata: [DONE] ignored\r\n\r\ndata: late\n\n")
        for split in 0 ... bytes.Length + 1 {
            using let parser = SseParser()
            let result = parser.Push(bytes.AsSpan(0, split)).Concat(parser.Push(bytes.AsSpan(split))).ToArray()
            Assert.Equal(2, result.Length)
            Assert.Equal(SseEventKind.Data, result[0].Kind)
            Assert.Equal("delta", result[0].Name)
            Assert.Equal("café 🚀\nexact", result[0].Data)
            Assert.Equal(SseEventKind.Done, result[1].Kind)
            Assert.True(parser.Complete(false).DoneSeen)
        }
    }

    @Theory
    @InlineData("{\"error\":{\"message\":\"failed\"}}")
    @InlineData(" \t{\"error\":{\"message\":\"failed\"}}")
    @InlineData(" \t{\"error\":{\"message\":\"failed\"}}\r\n")
    @InlineData(" {\n  \"error\": {\"message\": \"escaped \\\" } [\"}\n}\n")
    @InlineData("{\n  \"error\": {\"message\": \"failed\"}\n}")
    @InlineData("data: {\"error\":{\"message\":\"failed\"},\"choices\":[{\"finish_reason\":\"error\"}]}\n\n")
    public func MidStreamErrorEndsTheStream(frame string) {
        using let parser = SseParser()
        let events = parser.Push(Encoding.UTF8.GetBytes(frame))
        let error = if events.Count == 0 { parser.EndInput()!! } else { Assert.Single(events) }
        Assert.Equal(SseEventKind.ApiError, error.Kind)
        Assert.True(parser.IsStopped)
    }

    @Theory
    @InlineData("xxxxxxxxx", 8, 24, SseLimit.Line)
    @InlineData("data: é\ndata: é\n", 9, 4, SseLimit.Event)
    @InlineData("{\n  \"error\":\n  {}\n}", 16, 12, SseLimit.Event)
    public func LimitsRejectBeforeUnterminatedBuffersGrow(input string, lineBytes int32, eventBytes int32, limit SseLimit) {
        using let parser = SseParser(lineBytes, eventBytes)
        let bytes = Encoding.UTF8.GetBytes(input)
        let failure = Assert.Throws[SseLimitException](() -> { let _ = parser.Push(bytes) })
        Assert.Equal(limit, failure.Limit)
        Assert.True(parser.IsStopped)
    }

    @Fact
    public func AcceptsUtf8PayloadBelowEventLimitWithoutTrimmingSseFields() {
        using let parser = SseParser(8, 6)
        let result = parser.Push(Encoding.UTF8.GetBytes(" data:x\ndata: é\ndata: é\n\n"))
        Assert.Equal("é\né", Assert.Single(result).Data)
    }

    @Theory
    @InlineData("\n\n", false, false)
    @InlineData("\n\n", true, false)
    @InlineData("\r\r", false, false)
    @InlineData("\r\r", true, false)
    @InlineData("\r\n\r\n", false, false)
    @InlineData("\r\n\r\n", true, false)
    @InlineData("\r", false, true)
    @InlineData("", true, false)
    @InlineData("x\n\n", true, false)
    public func DefaultLineLimitAcceptsExactlyOneMiBOnlyWithATerminator(suffix string, split bool, splitCrlf bool) {
        using let parser = SseParser()
        let payload = String('é', (1_048_576 - 6) / 2)
        let line = "data: " + payload
        if split { Assert.Empty(parser.Push(Encoding.UTF8.GetBytes(line))) }
        let bytes = Encoding.UTF8.GetBytes(if split { suffix } else { line + suffix })
        if suffix == "" {
            let failure = Assert.Throws[SseLimitException](() -> { let _ = parser.EndInput() })
            Assert.Equal(SseLimit.Line, failure.Limit)
            Assert.Equal("Stream line exceeded the 1 MiB limit without a line ending.", failure.Message)
            let completion = parser.Complete(finalizable: true)
            Assert.Equal(SseEnd.LineLimitExceeded, completion.Reason)
            Assert.Equal(failure.Message, completion.LimitFailureMessage)
        } else if suffix == "x\n\n" {
            let failure = Assert.Throws[SseLimitException](() -> { let _ = parser.Push(bytes) })
            Assert.Equal(SseLimit.Line, failure.Limit)
        } else {
            let result = if splitCrlf {
                Assert.Empty(parser.Push(bytes))
                Assert.Empty(parser.Push(Encoding.UTF8.GetBytes("\n")))
                parser.Push(Encoding.UTF8.GetBytes("\r\n"))
            } else { parser.Push(bytes) }
            Assert.Equal(payload, Assert.Single(result).Data)
            Assert.Equal(SseEnd.Complete, parser.Complete(finalizable: true).Reason)
        }
    }

    @Theory
    @InlineData(-1)
    @InlineData(0)
    @InlineData(1)
    public func DefaultEventLimitRejectsAtFourMiBIncludingJoinNewlines(extraBytes int32) {
        using let parser = SseParser()
        let payload = String('a', 1_048_576 - 6)
        let line = Encoding.UTF8.GetBytes("data: " + payload + "\n")
        for i in 0 ... 4 { Assert.Empty(parser.Push(line)) }
        let lastLine = "data: " + String('b', 20 + extraBytes) + "\n"
        if extraBytes < 0 {
            let result = parser.Push(Encoding.UTF8.GetBytes(lastLine + "\n"))
            Assert.Equal(4_194_303, Encoding.UTF8.GetByteCount(Assert.Single(result).Data))
            Assert.Equal(SseEnd.Complete, parser.Complete(finalizable: true).Reason)
        } else {
            let tail = Encoding.UTF8.GetBytes(lastLine)
            let failure = Assert.Throws[SseLimitException](() -> { let _ = parser.Push(tail) })
            Assert.Equal(SseLimit.Event, failure.Limit)
            Assert.Equal("Stream event exceeded the 4 MiB limit.", failure.Message)
            Assert.True(parser.IsStopped)
            let completion = parser.Complete(finalizable: true)
            Assert.Equal(SseEnd.EventLimitExceeded, completion.Reason)
            Assert.Equal(failure.Message, completion.LimitFailureMessage)
        }
    }

    @Fact
    public func PendingSseFrameKeepsItsDispatchBoundary() {
        using let parser = SseParser()
        let events = parser.Push(Encoding.UTF8.GetBytes("data: {}\n{ignored\n\ndata: [DONE]\n\n"))
        Assert.Equal(2, events.Count)
        Assert.Equal(SseEventKind.Data, events[0].Kind)
        Assert.Equal("{}", events[0].Data)
        Assert.Equal(SseEventKind.Done, events[1].Kind)
    }

    @Theory
    @InlineData(false, "xxxxxxxxx", SseLimit.Line)
    @InlineData(true, "xxxxxxxxx", SseLimit.Line)
    @InlineData(false, "data: toolong\n", SseLimit.Event)
    @InlineData(true, "data: toolong\n", SseLimit.Event)
    public func LimitFailurePreservesCompletedFramesButPreventsCompletion(split bool, overflow string, limit SseLimit) {
        using let parser = SseParser(if limit == SseLimit.Line { 8 } else { 16 }, 3)
        let delivered = List[SseEvent]()
        let valid = "data: ok\n\n"
        if split { delivered.AddRange(parser.Push(Encoding.UTF8.GetBytes(valid))) }
        let bytes = Encoding.UTF8.GetBytes(if split { overflow } else { valid + overflow })
        let failure = Assert.Throws[SseLimitException](() -> { let _ = parser.Push(bytes) })
        delivered.AddRange(failure.CompletedFrames)
        Assert.Equal(limit, failure.Limit)
        Assert.Equal("ok", Assert.Single(delivered).Data)
        let completion = parser.Complete(finalizable: true)
        Assert.Equal(if limit == SseLimit.Line { SseEnd.LineLimitExceeded } else { SseEnd.EventLimitExceeded }, completion.Reason)
        Assert.Equal(failure.Message, completion.LimitFailureMessage)
    }

    @Theory
    @InlineData(false, false, false, SseCloseNotify.Unknown, SseEnd.NoChunks)
    @InlineData(true, false, false, SseCloseNotify.Unknown, SseEnd.MissingFinishReason)
    @InlineData(true, true, true, SseCloseNotify.Received, SseEnd.MissingToolCallId)
    @InlineData(true, true, false, SseCloseNotify.Missing, SseEnd.UnverifiedClose)
    @InlineData(true, true, false, SseCloseNotify.Received, SseEnd.Complete)
    public func SseFinalizationRequiresWireEvidence(hasChunk bool, finalizable bool, missingId bool,
                                                   close SseCloseNotify, reason SseEnd) {
        using let parser = SseParser()
        if hasChunk { let _ = parser.Push(Encoding.UTF8.GetBytes("data: {}\n\n")) }
        let result = parser.Complete(finalizable, missingId, responses: true, closeNotify: close)
        Assert.Equal(reason, result.Reason)
        Assert.Equal(close, result.CloseNotify)
        Assert.False(result.DoneSeen)
    }

    @Theory
    @InlineData(0, true, "connection")
    @InlineData(500, false, "connection")
    @InlineData(400, true, "bad_request")
    @InlineData(401, true, "authentication")
    @InlineData(403, true, "permission_denied")
    @InlineData(404, true, "not_found")
    @InlineData(409, true, "conflict")
    @InlineData(422, true, "unprocessable_entity")
    @InlineData(429, true, "rate_limit")
    @InlineData(529, true, "internal_server")
    @InlineData(418, true, "other")
    public func WireCategoryTable(status int32, hasHeaders bool, category string) {
        Assert.Equal(category, WireError.Categorize(status, hasHeaders))
    }

    @Fact
    public func WireErrorsPreserveCauseAndExactMessages() {
        let headers = Dictionary[string, []string]()
        headers.Add("X-Request-Id", []string{"abc"})
        let cause = WireCause("reset", "ECONNRESET")
        let error = WireError(429, headers, "{\"error\":{\"message\":\"busy (Request ID: abc)\",\"code\":\"busy\",\"param\":\"input\",\"type\":\"limit\"}}", cause)
        Assert.Equal("429 busy (Request ID: abc)", error.Message)
        Assert.Equal("429 status code (no body)", WireError(429, headers, "busy").Message)
        Assert.Equal("abc", error.RequestId)
        Assert.Equal("busy", error.Code)
        Assert.Equal("input", error.Param)
        Assert.Equal("limit", error.Type)
        Assert.Same(cause, error.Cause)
        Assert.Equal("503 status code (no body)", WireError(503, nil, nil).Message)
        let noStatus = WireError(0, nil, "").Message
        Assert.Equal("(no status code or body)", noStatus)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S06_087, 1), noStatus)
        let cancelled = WireError(nil, nil, nil, transport: TransportFailure.Classify("", cancelled: true))
        Assert.Equal("user_abort", cancelled.Category)
        Assert.Equal("Request was aborted.", cancelled.Message)
        Assert.Equal("Error: Request was aborted.", InterfaceStrings.Format(StringKeys.S05_006, 1))
    }

    @Theory
    @InlineData("Request-ID", false)
    @InlineData("X-GitHub-Request-Id", true)
    @InlineData("X-Request-Id", true)
    public func CapturesResponseMetadata(idHeader string, github bool) {
        let headers = Dictionary[string, []string]()
        headers.Add(idHeader, []string{"abc"})
        headers.Add("Retry-After", []string{"2"})
        headers.Add("Retry-After-Ms", []string{"250"})
        headers.Add("X-Should-Retry", []string{"true"})
        headers.Add("X-Quota-Snapshot-Chat", []string{"remaining=1"})
        let result = ResponseMetadata(headers, github)
        Assert.Equal("abc", result.Get("x-request-id"))
        Assert.Equal("2", result.Get("retry-after"))
        Assert.Equal("250", result.Get("retry-after-ms"))
        Assert.Equal("true", result.Get("x-should-retry"))
        Assert.Equal(if github { "remaining=1" } else { nil }, result.Get("x-quota-snapshot-chat"))
    }

    @Theory
    @InlineData("Timeout", "ETIMEDOUT", TransportFailureKind.Timeout, false)
    @InlineData("tcp bind local error: EADDRINUSE", "EADDRINUSE", TransportFailureKind.Connection, true)
    @InlineData("ENOBUFS", "ENOBUFS", TransportFailureKind.Connection, true)
    @InlineData("client error (connect): ECONNREFUSED", "ECONNREFUSED", TransportFailureKind.Connection, true)
    @InlineData("tcp connect error: ENOTFOUND", "ENOTFOUND", TransportFailureKind.Connection, true)
    @InlineData("connect-stage ECONNRESET", "ECONNRESET", TransportFailureKind.Connection, true)
    public func TransportRecognizesErrnoAndConnectStage(message string, errno string,
                                                        kind TransportFailureKind, connect bool) {
        let result = TransportFailure.Classify(message)
        Assert.Equal(kind, result.Kind)
        Assert.Equal(connect, result.ConnectStage)
        Assert.EndsWith("[$errno]", result.Message)
        Assert.Equal(result.Message, TransportFailure.Classify(result.Message).Message)
        Assert.Equal(TransportFailureKind.Configuration, TransportFailure.Classify(message, configuration: true).Kind)
    }

    @Fact
    public func RetryAfterUsesInjectedClockAndRefusesExcessiveDelay() {
        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 22, 12, 0, 0, TimeSpan.Zero))
        let date = clock.GetUtcNow().AddSeconds(3).ToString("R", CultureInfo.InvariantCulture)
        let cap = TimeSpan.FromSeconds(4)
        Assert.Equal[TimeSpan?](TimeSpan.FromSeconds(3), RetryDelay.RetryAfter(nil, date, 503, clock, cap, cap))
        Assert.Equal[TimeSpan?](TimeSpan.FromMilliseconds(250), RetryDelay.RetryAfter("250", date, 503, clock, cap, cap))
        Assert.Equal[TimeSpan?](TimeSpan.FromSeconds(1), RetryDelay.RetryAfter(nil, "0", 429, clock, cap, cap))
        Assert.Equal[TimeSpan?](cap, RetryDelay.RetryAfter(nil, "4", 503, clock, cap, cap, 1))
        Assert.Null(RetryDelay.RetryAfter(nil, "5", 503, clock, cap, TimeSpan.FromSeconds(6)))
        Assert.Null(RetryDelay.RetryAfter(nil, date, 503, clock, cap, TimeSpan.FromSeconds(2)))
    }

    @Theory
    @InlineData("4294967.294", 0.0, true)
    @InlineData("4294967.295", 0.0, false)
    @InlineData("4320000", 0.0, false)
    @InlineData("4000000", 1.0, false)
    public func RetryAfterHonorsSchedulerRange(seconds string, sample float64, accepted bool) {
        let clock = ManualTimeProvider()
        let cap = TimeSpan.FromDays(60)
        let delay = RetryDelay.RetryAfter(nil, seconds, 503, clock, cap, cap, sample)
        Assert.Equal(accepted, delay.HasValue)
    }

    @Theory
    @InlineData(0.0, 4800)
    @InlineData(1.0, 7200)
    public func ApiFallbackJitterUsesBothEndpoints(sample float64, expectedMilliseconds int32) {
        let delay = RetryDelay.ApiBackoff(nil, nil, 6.0, ManualTimeProvider(), TimeSpan.FromSeconds(180), sample)
        Assert.Equal(int64(expectedMilliseconds), delay.Value.Ticks / TimeSpan.TicksPerMillisecond)
    }

    @Theory
    @InlineData(0, 0.0, 800)
    @InlineData(0, 1.0, 1200)
    @InlineData(2, 0.5, 4000)
    @InlineData(40, 1.0, 5000)
    public func ExponentialBackoffBounds(attempt int32, sample float64, milliseconds int32) {
        Assert.Equal(TimeSpan.FromMilliseconds(milliseconds),
            RetryDelay.Exponential(attempt, TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(5), sample))
    }

    @Fact
    public async func BackoffSleepCancelsWithoutAdvancingClock() Task {
        let clock = ManualTimeProvider()
        using let stop = CancellationTokenSource()
        let sleeping = RetryDelay.SleepAsync(TimeSpan.FromSeconds(5), clock, stop.Token)
        Assert.False(sleeping.IsCompleted)
        stop.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> sleeping)
        Assert.True(sleeping.IsCanceled)
    }
}
