package Spike.S2.Tests

import Galaxy.Testing.Common
import Spike.S2.Json
import System
import System.Buffers
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Tasks
import Xunit

internal class BlockingAfterPayloadReadStream : Stream {
    private let initialData []uint8
    private var offset int32 = 0
    private let releaseGate TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private let blocked TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

    public prop Blocked Task -> blocked.Task

    public init(initialData []uint8) {
        this.initialData = initialData
    }

    public func Release() {
        let _ = releaseGate.TrySetResult()
    }

    public override prop CanRead bool -> true
    public override prop CanSeek bool -> false
    public override prop CanWrite bool -> false
    public override prop Length int64 -> throw NotSupportedException()
    public override prop Position int64 {
        get -> throw NotSupportedException()
        set -> throw NotSupportedException()
    }

    public override func Flush() { }

    // Simulates a blocking OS stdin read that does not wake on CancellationToken.
    public override func Read(buffer []uint8, offset int32, count int32) int32 {
        if this.offset < initialData.Length {
            let remaining = initialData.Length - this.offset
            let toCopy = Math.Min(count, remaining)
            Buffer.BlockCopy(initialData, this.offset, buffer, offset, toCopy)
            this.offset += toCopy
            return toCopy
        }
        let _ = blocked.TrySetResult()
        releaseGate.Task.GetAwaiter().GetResult()
        return 0
    }

    public override func ReadAsync(
        buffer Memory[uint8],
        cancellationToken CancellationToken = default(CancellationToken)
    ) ValueTask[int32] {
        return ValueTask[int32](Task.Run(() -> {
            let tmp = [buffer.Length]uint8
            let n = Read(tmp, 0, tmp.Length)
            if n > 0 {
                Span[uint8](tmp, 0, n).CopyTo(buffer.Span)
            }
            return n
        }))
    }

    public override func Seek(offset int64, origin SeekOrigin) int64 -> throw NotSupportedException()
    public override func SetLength(value int64) -> throw NotSupportedException()
    public override func Write(buffer []uint8, offset int32, count int32) -> throw NotSupportedException()

    protected override func Dispose(disposing bool) {
        if disposing {
            Release()
        }
        base.Dispose(disposing)
    }
}

internal class FaultingWriteStream : Stream {
    public override prop CanRead bool -> false
    public override prop CanSeek bool -> false
    public override prop CanWrite bool -> true
    public override prop Length int64 -> throw NotSupportedException()
    public override prop Position int64 {
        get -> throw NotSupportedException()
        set -> throw NotSupportedException()
    }

    public override func Flush() -> throw IOException("Simulated broken stdout flush.")
    public override func Read(buffer []uint8, offset int32, count int32) int32 -> throw NotSupportedException()
    public override func Seek(offset int64, origin SeekOrigin) int64 -> throw NotSupportedException()
    public override func SetLength(value int64) -> throw NotSupportedException()
    public override func Write(buffer []uint8, offset int32, count int32) -> throw IOException("Simulated broken stdout write.")
}

@Collection("Spike.S2.Json")
public class SpikeS2StdioTests {
    private let fixture JsonArtifactsFixture
    private let defaultTimeout TimeSpan = TimeSpan.FromSeconds(30)

    public init(fixture JsonArtifactsFixture) {
        this.fixture = fixture
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func KnownEvents_GoldenRoundTrips_MatchExactly(mode JsonRuntimeMode) Task {
        let cases = [](string, string, string, string){
            ("session.start.json", "session.start.expected.json", "SessionStartEvent", "session.start"),
            ("user.message.json", "user.message.expected.json", "UserMessageEvent", "user.message"),
            ("assistant.message.json", "assistant.message.expected.json", "AssistantMessageEvent", "assistant.message"),
            ("tool.execution_complete.json", "tool.execution_complete.expected.json", "ToolExecutionCompleteEvent", "tool.execution_complete")
        }

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)
        var reqId = 1
        for entry in cases {
            let (inputFile, expectedFile, expectedRuntimeType, expectedEventType) = entry
            let inputPath = fixture.InputPath("events", inputFile)
            let expectedPath = fixture.ExpectedGoldenPath("events", expectedFile)
            let inputJson = File.ReadAllText(inputPath, UTF8Encoding(false)).Trim()

            let replyBytes = await session.SendRpcRequestAsync(reqId, "event.roundtrip", inputJson, defaultTimeout)
            reqId += 1

            using let replyDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](replyBytes))
            let result = replyDoc.RootElement.GetProperty("result")
            Assert.Equal(expectedRuntimeType, result.GetProperty("runtimeType").GetString())
            Assert.Equal(expectedEventType, result.GetProperty("eventType").GetString())
            Assert.False(result.GetProperty("isUnknown").GetBoolean())

            let actualJson = result.GetProperty("event").GetRawText()
            // Strict non-rebless identity equality against the immutable input fixture + separate expected golden.
            Assert.Equal(inputJson, actualJson)
            GoldenAssert.MatchesFile(expectedPath, actualJson + "\n")
        }

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func UnknownEvent_PreservesTypeDiscriminatorAndRawDataPayload(mode JsonRuntimeMode) Task {
        let inputPath = fixture.InputPath("events", "unknown.event.json")
        let expectedPath = fixture.ExpectedGoldenPath("events", "unknown.event.expected.json")
        let inputJson = File.ReadAllText(inputPath, UTF8Encoding(false)).Trim()

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)
        let replyBytes = await session.SendRpcRequestAsync(1, "event.roundtrip", inputJson, defaultTimeout)

        using let replyDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](replyBytes))
        let result = replyDoc.RootElement.GetProperty("result")
        Assert.Equal("UnknownSessionEvent", result.GetProperty("runtimeType").GetString())
        Assert.Equal("custom.future_event.v2", result.GetProperty("eventType").GetString())
        Assert.True(result.GetProperty("isUnknown").GetBoolean())

        let actualJson = result.GetProperty("event").GetRawText()
        Assert.Equal(inputJson, actualJson)
        GoldenAssert.MatchesFile(expectedPath, actualJson + "\n")

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func OpaqueJsonElement_NoncanonicalPayload_PreservedVerbatim(mode JsonRuntimeMode) Task {
        let inputPath = fixture.InputPath("events", "unknown.noncanonical.json")
        let expectedPath = fixture.ExpectedGoldenPath("events", "unknown.noncanonical.expected.json")
        let inputJson = File.ReadAllText(inputPath, UTF8Encoding(false)).Trim()

        let assistantWithNoncanonicalArgs = "{\"id\":\"evt-010\",\"timestamp\":\"2026-12-17T00:00:09Z\",\"parentId\":\"evt-009\",\"type\":\"assistant.message\",\"data\":{\"messageId\":\"m-nc\",\"content\":\"tool call\",\"toolRequests\":[{\"toolCallId\":\"tc-nc\",\"name\":\"probe\",\"arguments\":{ \"s\":\"\\u0061\", \"count\": 1.00 }}]}}"

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)

        // 1. Unknown event opaque data preserves whitespace, \u0061 escape spellings, numeric token formatting, and lone surrogates verbatim.
        let r1 = await session.SendRpcRequestAsync(1, "event.roundtrip", inputJson, defaultTimeout)
        using let d1 = JsonDocument.Parse(ReadOnlyMemory[uint8](r1))
        let res1 = d1.RootElement.GetProperty("result")
        Assert.Equal("UnknownSessionEvent", res1.GetProperty("runtimeType").GetString())
        Assert.Equal("custom.noncanonical.v1", res1.GetProperty("eventType").GetString())
        Assert.True(res1.GetProperty("isUnknown").GetBoolean())

        let actualUnknown = res1.GetProperty("event").GetRawText()
        Assert.Equal(inputJson, actualUnknown)
        Assert.Contains("{ \"s\":\"\\u0061\"", actualUnknown, StringComparison.Ordinal)
        GoldenAssert.MatchesFile(expectedPath, actualUnknown + "\n")

        // 2. Assistant message tool request opaque arguments also preserve whitespace and escape spellings verbatim.
        let r2 = await session.SendRpcRequestAsync(2, "event.roundtrip", assistantWithNoncanonicalArgs, defaultTimeout)
        using let d2 = JsonDocument.Parse(ReadOnlyMemory[uint8](r2))
        let res2 = d2.RootElement.GetProperty("result")
        Assert.Equal("AssistantMessageEvent", res2.GetProperty("runtimeType").GetString())
        let actualAssistant = res2.GetProperty("event").GetRawText()
        Assert.Equal(assistantWithNoncanonicalArgs, actualAssistant)
        Assert.Contains("\"arguments\":{ \"s\":\"\\u0061\", \"count\": 1.00 }", actualAssistant, StringComparison.Ordinal)

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func UnknownNestedFields_IgnoredAtEveryLevel(mode JsonRuntimeMode) Task {
        let inputPath = fixture.InputPath("events", "unknown.nested-fields.json")
        let expectedPath = fixture.ExpectedGoldenPath("events", "unknown.nested-fields.expected.json")
        let inputJson = File.ReadAllText(inputPath, UTF8Encoding(false)).Trim()

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)
        let replyBytes = await session.SendRpcRequestAsync(1, "event.roundtrip", inputJson, defaultTimeout)

        using let replyDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](replyBytes))
        let result = replyDoc.RootElement.GetProperty("result")
        Assert.Equal("UserMessageEvent", result.GetProperty("runtimeType").GetString())
        Assert.Equal("user.message", result.GetProperty("eventType").GetString())
        Assert.False(result.GetProperty("isUnknown").GetBoolean())

        let roundTrippedEventJson = result.GetProperty("event").GetRawText() + "\n"
        GoldenAssert.MatchesFile(expectedPath, roundTrippedEventJson)

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func OutOfOrderTypeDiscriminator_KnownAndUnknownEventsDecodeCleanly(mode JsonRuntimeMode) Task {
        let knownInput = File.ReadAllText(fixture.InputPath("events", "out-of-order.known.json"), UTF8Encoding(false)).Trim()
        let knownExpectedPath = fixture.ExpectedGoldenPath("events", "out-of-order.known.expected.json")
        let unknownInput = File.ReadAllText(fixture.InputPath("events", "out-of-order.unknown.json"), UTF8Encoding(false)).Trim()
        let unknownExpectedPath = fixture.ExpectedGoldenPath("events", "out-of-order.unknown.expected.json")

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)

        let knownReply = await session.SendRpcRequestAsync(1, "event.roundtrip", knownInput, defaultTimeout)
        using let knownDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](knownReply))
        let knownResult = knownDoc.RootElement.GetProperty("result")
        Assert.Equal("SessionStartEvent", knownResult.GetProperty("runtimeType").GetString())
        Assert.Equal("session.start", knownResult.GetProperty("eventType").GetString())
        Assert.False(knownResult.GetProperty("isUnknown").GetBoolean())
        GoldenAssert.MatchesFile(knownExpectedPath, knownResult.GetProperty("event").GetRawText() + "\n")

        let unknownReply = await session.SendRpcRequestAsync(2, "event.roundtrip", unknownInput, defaultTimeout)
        using let unknownDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](unknownReply))
        let unknownResult = unknownDoc.RootElement.GetProperty("result")
        Assert.Equal("UnknownSessionEvent", unknownResult.GetProperty("runtimeType").GetString())
        Assert.Equal("future.out_of_order.v1", unknownResult.GetProperty("eventType").GetString())
        Assert.True(unknownResult.GetProperty("isUnknown").GetBoolean())
        GoldenAssert.MatchesFile(unknownExpectedPath, unknownResult.GetProperty("event").GetRawText() + "\n")

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func SessionEvent_LoneSurrogateEscapes_RoundTripAcrossUnknownEventToolArgumentsAndUserMessage(mode JsonRuntimeMode) Task {
        let unknownEventJson = "{\"id\":\"evt-ls-1\",\"timestamp\":\"2026-12-17T00:00:10Z\",\"parentId\":null,\"type\":\"custom.surrogate\",\"data\":{\"lone\":\"\\ud800\",\"nested\":{\"\\udfff\":\"key-surrogate\"}}}"
        let assistantEventJson = "{\"id\":\"evt-ls-2\",\"timestamp\":\"2026-12-17T00:00:11Z\",\"parentId\":\"evt-ls-1\",\"type\":\"assistant.message\",\"data\":{\"messageId\":\"m-ls\",\"content\":\"calling \\ud800 tool\",\"toolRequests\":[{\"toolCallId\":\"tc-1\",\"name\":\"probe\",\"arguments\":{\"raw\":\"\\ud800\",\"\\udc00\":\"val\"}}]}}"
        let userEventJson = "{\"id\":\"evt-ls-3\",\"timestamp\":\"2026-12-17T00:00:12Z\",\"parentId\":\"evt-ls-2\",\"type\":\"user.message\",\"data\":{\"content\":\"prefix-\\ud800-middle-\\udc00-suffix\"}}"

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)

        // 1. Unknown event with lone surrogates in both value and property name of opaque data.
        let r1 = await session.SendRpcRequestAsync(1, "event.roundtrip", unknownEventJson, defaultTimeout)
        using let d1 = JsonDocument.Parse(ReadOnlyMemory[uint8](r1))
        Assert.False(d1.RootElement.TryGetProperty("error", out _), "Unexpected error on unknown event lone surrogate: ${d1.RootElement.GetRawText()}")
        let res1 = d1.RootElement.GetProperty("result")
        Assert.Equal("UnknownSessionEvent", res1.GetProperty("runtimeType").GetString())
        Assert.Equal("custom.surrogate", res1.GetProperty("eventType").GetString())
        Assert.Equal(unknownEventJson, res1.GetProperty("event").GetRawText())

        // 2. Assistant message with lone surrogate in typed content AND tool request arguments (value + property name).
        let r2 = await session.SendRpcRequestAsync(2, "event.roundtrip", assistantEventJson, defaultTimeout)
        using let d2 = JsonDocument.Parse(ReadOnlyMemory[uint8](r2))
        Assert.False(d2.RootElement.TryGetProperty("error", out _), "Unexpected error on assistant tool arguments lone surrogate: ${d2.RootElement.GetRawText()}")
        let res2 = d2.RootElement.GetProperty("result")
        Assert.Equal("AssistantMessageEvent", res2.GetProperty("runtimeType").GetString())
        let expectedAssistant = "{\"id\":\"evt-ls-2\",\"timestamp\":\"2026-12-17T00:00:11Z\",\"parentId\":\"evt-ls-1\",\"type\":\"assistant.message\",\"data\":{\"messageId\":\"m-ls\",\"content\":\"calling \\uD800 tool\",\"toolRequests\":[{\"toolCallId\":\"tc-1\",\"name\":\"probe\",\"arguments\":{\"raw\":\"\\ud800\",\"\\udc00\":\"val\"}}]}}"
        Assert.Equal(expectedAssistant, res2.GetProperty("event").GetRawText())

        // 3. User message with lone surrogates in typed content string.
        let r3 = await session.SendRpcRequestAsync(3, "event.roundtrip", userEventJson, defaultTimeout)
        using let d3 = JsonDocument.Parse(ReadOnlyMemory[uint8](r3))
        Assert.False(d3.RootElement.TryGetProperty("error", out _), "Unexpected error on user message lone surrogate: ${d3.RootElement.GetRawText()}")
        let res3 = d3.RootElement.GetProperty("result")
        Assert.Equal("UserMessageEvent", res3.GetProperty("runtimeType").GetString())
        let expectedUser = "{\"id\":\"evt-ls-3\",\"timestamp\":\"2026-12-17T00:00:12Z\",\"parentId\":\"evt-ls-2\",\"type\":\"user.message\",\"data\":{\"content\":\"prefix-\\uD800-middle-\\uDC00-suffix\"}}"
        Assert.Equal(expectedUser, res3.GetProperty("event").GetRawText())

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func AssistantMessage_ToolRequestArguments_DistinguishesExplicitNullFromMissing(mode JsonRuntimeMode) Task {
        let inputJson = "{\"id\":\"evt-arg-1\",\"timestamp\":\"2026-12-17T00:00:15Z\",\"parentId\":null,\"type\":\"assistant.message\",\"data\":{\"messageId\":\"m-args\",\"content\":\"args check\",\"toolRequests\":[{\"toolCallId\":\"call-missing\",\"name\":\"noop\"},{\"toolCallId\":\"call-null\",\"name\":\"nullable\",\"arguments\":null},{\"toolCallId\":\"call-obj\",\"name\":\"typed\",\"arguments\":{\"x\":1}}]}}"

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)
        let reply = await session.SendRpcRequestAsync(1, "event.roundtrip", inputJson, defaultTimeout)

        using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply))
        let evtElem = doc.RootElement.GetProperty("result").GetProperty("event")
        Assert.Equal(inputJson, evtElem.GetRawText())

        let toolRequests = evtElem.GetProperty("data").GetProperty("toolRequests")
        Assert.Equal(3, toolRequests.GetArrayLength())
        Assert.False(toolRequests[0].TryGetProperty("arguments", out _), "Missing 'arguments' must stay absent.")
        Assert.True(toolRequests[1].TryGetProperty("arguments", out let nullArg), "Explicit '\"arguments\":null' must be preserved.")
        Assert.Equal(JsonValueKind.Null, nullArg.ValueKind)
        Assert.True(toolRequests[2].TryGetProperty("arguments", out let objArg))
        Assert.Equal(1, objArg.GetProperty("x").GetInt32())

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func NativePolymorphismProbe_EmpiricallyProvesStjDropsUnknownTypeAndCollisionsThrow(mode JsonRuntimeMode) Task {
        let knownOutOfOrder = File.ReadAllText(fixture.InputPath("events", "out-of-order.known.json"), UTF8Encoding(false)).Trim()
        let unknownEvent = File.ReadAllText(fixture.InputPath("events", "out-of-order.unknown.json"), UTF8Encoding(false)).Trim()
        let paramsJson = "{\"knownOutOfOrder\":$knownOutOfOrder,\"unknownEvent\":$unknownEvent}"

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)
        let replyBytes = await session.SendRpcRequestAsync(1, "probe.nativePolymorphism", paramsJson, defaultTimeout)

        using let replyDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](replyBytes))
        let result = replyDoc.RootElement.GetProperty("result")

        Assert.Equal("NativeSessionStartEvent", result.GetProperty("knownRuntimeType").GetString())
        Assert.True(result.GetProperty("knownOutOfOrderMatched").GetBoolean())
        Assert.Equal(1, result.GetProperty("knownExtensionDataKeyCount").GetInt32())

        Assert.Equal("NativePolyEventBase", result.GetProperty("unknownRuntimeType").GetString())
        Assert.False(result.GetProperty("unknownExtensionDataHasType").GetBoolean())
        Assert.True(result.GetProperty("unknownExtensionDataHasData").GetBoolean())
        Assert.False(result.GetProperty("unknownReserializedHasType").GetBoolean())

        Assert.True(result.GetProperty("collidingTypePropertyThrew").GetBoolean())
        Assert.Equal("System.InvalidOperationException", result.GetProperty("collidingExceptionType").GetString())
        Assert.Contains("conflicts with an existing metadata property name", result.GetProperty("collidingExceptionMessage").GetString() ?? "", StringComparison.Ordinal)

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func JsonFidelity_PropertyOrder_PreservedVerbatim(mode JsonRuntimeMode) Task {
        let inputPath = fixture.InputPath("fidelity", "property-order.json")
        let expectedPath = fixture.ExpectedGoldenPath("fidelity", "property-order.expected.json")
        let inputJson = File.ReadAllText(inputPath, UTF8Encoding(false)).Trim()

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)

        let rtReply = await session.SendRpcRequestAsync(1, "fidelity.roundtrip", inputJson, defaultTimeout)
        using let rtDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](rtReply))
        let actualJson = rtDoc.RootElement.GetProperty("result").GetRawText()
        Assert.Equal(inputJson, actualJson)
        GoldenAssert.MatchesFile(expectedPath, actualJson + "\n")

        let inspectParams = "{\"payload\":$inputJson,\"checkKeys\":[]}"
        let inspectReply = await session.SendRpcRequestAsync(2, "fidelity.inspect", inspectParams, defaultTimeout)
        using let inspectDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](inspectReply))
        let order = inspectDoc.RootElement.GetProperty("result").GetProperty("propertyOrder")
            .EnumerateArray()
            .Select(e -> e.GetString() ?? "")
            .ToArray()
        Assert.Equal([]string{"z_first", "a_second", "m_nested", "b_array", "k_final"}, order)

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func JsonFidelity_MissingKeyVsExplicitNull_StrictlyDistinct(mode JsonRuntimeMode) Task {
        let inputPath = fixture.InputPath("fidelity", "missing-vs-null.json")
        let expectedPath = fixture.ExpectedGoldenPath("fidelity", "missing-vs-null.expected.json")
        let inputJson = File.ReadAllText(inputPath, UTF8Encoding(false)).Trim()

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)

        let rtReply = await session.SendRpcRequestAsync(1, "fidelity.roundtrip", inputJson, defaultTimeout)
        using let rtDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](rtReply))
        let actualJson = rtDoc.RootElement.GetProperty("result").GetRawText()
        Assert.Equal(inputJson, actualJson)
        GoldenAssert.MatchesFile(expectedPath, actualJson + "\n")

        let inspectParams = "{\"payload\":$inputJson,\"checkKeys\":[\"explicitNull\",\"missingKey\",\"presentString\",\"presentFalse\",\"presentZero\",\"absentNested\"]}"
        let inspectReply = await session.SendRpcRequestAsync(2, "fidelity.inspect", inspectParams, defaultTimeout)
        using let inspectDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](inspectReply))
        let states = inspectDoc.RootElement.GetProperty("result").GetProperty("keyStates")
        Assert.Equal("null", states.GetProperty("explicitNull").GetString())
        Assert.Equal("missing", states.GetProperty("missingKey").GetString())
        Assert.Equal("present", states.GetProperty("presentString").GetString())
        Assert.Equal("present", states.GetProperty("presentFalse").GetString())
        Assert.Equal("present", states.GetProperty("presentZero").GetString())
        Assert.Equal("missing", states.GetProperty("absentNested").GetString())

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func JsonFidelity_Int64MinAndUInt64Max_RoundTripLosslessly(mode JsonRuntimeMode) Task {
        let inputPath = fixture.InputPath("fidelity", "int64-uint64-bounds.json")
        let expectedPath = fixture.ExpectedGoldenPath("fidelity", "int64-uint64-bounds.expected.json")
        let inputJson = File.ReadAllText(inputPath, UTF8Encoding(false)).Trim()

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)

        let rtReply = await session.SendRpcRequestAsync(1, "fidelity.roundtrip", inputJson, defaultTimeout)
        using let rtDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](rtReply))
        let actualJson = rtDoc.RootElement.GetProperty("result").GetRawText()
        Assert.Equal(inputJson, actualJson)
        GoldenAssert.MatchesFile(expectedPath, actualJson + "\n")

        let inspectParams = "{\"payload\":$inputJson,\"checkKeys\":[\"int64Min\",\"uint64Max\"],\"int64Key\":\"int64Min\",\"uint64Key\":\"uint64Max\"}"
        let inspectReply = await session.SendRpcRequestAsync(2, "fidelity.inspect", inspectParams, defaultTimeout)
        using let inspectDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](inspectReply))
        let result = inspectDoc.RootElement.GetProperty("result")
        Assert.Equal("-9223372036854775808", result.GetProperty("exactInt64").GetString())
        Assert.Equal("-9223372036854775808", result.GetProperty("exactInt64NodeRoundTrip").GetString())
        Assert.Equal("18446744073709551615", result.GetProperty("exactUInt64").GetString())
        Assert.Equal("18446744073709551615", result.GetProperty("exactUInt64NodeRoundTrip").GetString())

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func JsonFidelity_InspectNonNumericInt64AndUInt64Keys_OmitsFieldsWithoutThrowing(mode JsonRuntimeMode) Task {
        let payloadJson = "{\"strVal\":\"x\",\"boolVal\":false,\"objVal\":{\"a\":1},\"nullVal\":null}"
        let inspectParams = "{\"payload\":$payloadJson,\"checkKeys\":[\"strVal\",\"boolVal\",\"nullVal\"],\"int64Key\":\"strVal\",\"uint64Key\":\"boolVal\"}"

        let surrogatePayloadJson = "{\"\\ud800\":1,\"strVal\":\"x\",\"boolVal\":false}"
        let surrogateInspectParams = "{\"payload\":$surrogatePayloadJson,\"checkKeys\":[\"strVal\",\"boolVal\"],\"int64Key\":\"strVal\",\"uint64Key\":\"boolVal\"}"

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)

        let r1 = await session.SendRpcRequestAsync(1, "fidelity.inspect", inspectParams, defaultTimeout)
        using let d1 = JsonDocument.Parse(ReadOnlyMemory[uint8](r1))
        Assert.False(d1.RootElement.TryGetProperty("error", out _), "Non-numeric int64Key/uint64Key must not throw: ${d1.RootElement.GetRawText()}")
        let res1 = d1.RootElement.GetProperty("result")
        Assert.False(res1.TryGetProperty("exactInt64", out _))
        Assert.False(res1.TryGetProperty("exactUInt64", out _))
        Assert.Equal(payloadJson, res1.GetProperty("roundTripped").GetRawText())

        let r2 = await session.SendRpcRequestAsync(2, "fidelity.inspect", surrogateInspectParams, defaultTimeout)
        using let d2 = JsonDocument.Parse(ReadOnlyMemory[uint8](r2))
        Assert.False(d2.RootElement.TryGetProperty("error", out _), "Non-numeric keys on lone-surrogate-key object must not throw: ${d2.RootElement.GetRawText()}")
        let res2 = d2.RootElement.GetProperty("result")
        Assert.False(res2.TryGetProperty("exactInt64", out _))
        Assert.False(res2.TryGetProperty("exactUInt64", out _))
        Assert.Equal(surrogatePayloadJson, res2.GetProperty("roundTripped").GetRawText())

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func JsonFidelity_LoneSurrogateEscapes_RoundTripCleanly(mode JsonRuntimeMode) Task {
        let inputPath = fixture.InputPath("fidelity", "lone-surrogate.json")
        let expectedPath = fixture.ExpectedGoldenPath("fidelity", "lone-surrogate.expected.json")
        let inputJson = File.ReadAllText(inputPath, UTF8Encoding(false)).Trim()

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)
        let rtReply = await session.SendRpcRequestAsync(1, "fidelity.roundtrip", inputJson, defaultTimeout)

        using let rtDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](rtReply))
        let rawResult = rtDoc.RootElement.GetProperty("result").GetRawText() + "\n"
        GoldenAssert.MatchesFile(expectedPath, rawResult)

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func JsonFidelity_LoneSurrogatePropertyNames_RoundTripAndInspectCleanly(mode JsonRuntimeMode) Task {
        let topKeyPayload = "{\"\\ud800\":1}"
        let nestedKeyPayload = "{\"nested\":[{\"\\udfff\":null}],\"explicitNull\":null,\"int64Min\":-9223372036854775808}"
        let inspectPayload = "{\"\\ud800\":1,\"explicitNull\":null,\"nested\":[{\"\\udfff\":null}],\"int64Min\":-9223372036854775808}"
        let inspectParams = "{\"payload\":$inspectPayload,\"checkKeys\":[\"\\ud800\",\"explicitNull\",\"missingKey\"],\"int64Key\":\"int64Min\"}"

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)

        let r1 = await session.SendRpcRequestAsync(1, "fidelity.roundtrip", topKeyPayload, defaultTimeout)
        using let d1 = JsonDocument.Parse(ReadOnlyMemory[uint8](r1))
        Assert.False(d1.RootElement.TryGetProperty("error", out _), "Unexpected error on top-level lone-surrogate key: ${d1.RootElement.GetRawText()}")
        Assert.Equal(topKeyPayload, d1.RootElement.GetProperty("result").GetRawText())

        let r2 = await session.SendRpcRequestAsync(2, "fidelity.roundtrip", nestedKeyPayload, defaultTimeout)
        using let d2 = JsonDocument.Parse(ReadOnlyMemory[uint8](r2))
        Assert.False(d2.RootElement.TryGetProperty("error", out _), "Unexpected error on nested lone-surrogate key: ${d2.RootElement.GetRawText()}")
        Assert.Equal(nestedKeyPayload, d2.RootElement.GetProperty("result").GetRawText())

        let r3 = await session.SendRpcRequestAsync(3, "fidelity.inspect", inspectParams, defaultTimeout)
        using let d3 = JsonDocument.Parse(ReadOnlyMemory[uint8](r3))
        Assert.False(d3.RootElement.TryGetProperty("error", out _), "Unexpected error on fidelity.inspect with lone-surrogate keys: ${d3.RootElement.GetRawText()}")
        let res3 = d3.RootElement.GetProperty("result")
        Assert.Equal("[\"\\uD800\",\"explicitNull\",\"nested\",\"int64Min\"]", res3.GetProperty("propertyOrder").GetRawText())
        Assert.Equal("{\"\\uD800\":\"present\",\"explicitNull\":\"null\",\"missingKey\":\"missing\"}", res3.GetProperty("keyStates").GetRawText())
        Assert.Equal("-9223372036854775808", res3.GetProperty("exactInt64").GetString())
        Assert.Equal(inspectPayload, res3.GetProperty("roundTripped").GetRawText())

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func JsonRpcValidation_StrictVersionAndExactErrorCodes(mode JsonRuntimeMode) Task {
        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)

        // 1. Malformed JSON -> -32700 Parse Error (id: null)
        let rParse = await session.SendRawPayloadAsync("{not valid json", defaultTimeout)
        using let dParse = JsonDocument.Parse(ReadOnlyMemory[uint8](rParse))
        Assert.Equal(JsonValueKind.Null, dParse.RootElement.GetProperty("id").ValueKind)
        Assert.Equal(JsonRpcServer.ParseErrorCode, dParse.RootElement.GetProperty("error").GetProperty("code").GetInt32())

        // 2. Missing "jsonrpc" -> -32600 Invalid Request (id echoed)
        let rMissingVer = await session.SendRawPayloadAsync("{\"id\":1,\"method\":\"ping\"}", defaultTimeout)
        using let dMissingVer = JsonDocument.Parse(ReadOnlyMemory[uint8](rMissingVer))
        Assert.Equal(1, dMissingVer.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(JsonRpcServer.InvalidRequestCode, dMissingVer.RootElement.GetProperty("error").GetProperty("code").GetInt32())

        // 3. Wrong "jsonrpc":"1.0" -> -32600 Invalid Request (id echoed)
        let rWrongVer = await session.SendRawPayloadAsync("{\"jsonrpc\":\"1.0\",\"id\":2,\"method\":\"ping\"}", defaultTimeout)
        using let dWrongVer = JsonDocument.Parse(ReadOnlyMemory[uint8](rWrongVer))
        Assert.Equal(2, dWrongVer.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(JsonRpcServer.InvalidRequestCode, dWrongVer.RootElement.GetProperty("error").GetProperty("code").GetInt32())

        // 4. Non-object JSON root -> -32600 Invalid Request
        let rArray = await session.SendRawPayloadAsync("[1,2,3]", defaultTimeout)
        using let dArray = JsonDocument.Parse(ReadOnlyMemory[uint8](rArray))
        Assert.Equal(JsonRpcServer.InvalidRequestCode, dArray.RootElement.GetProperty("error").GetProperty("code").GetInt32())

        // 5. Unknown method -> -32601 Method Not Found
        let rUnknownMethod = await session.SendRpcRequestAsync(3, "no.such.method", nil, defaultTimeout)
        using let dUnknownMethod = JsonDocument.Parse(ReadOnlyMemory[uint8](rUnknownMethod))
        Assert.Equal(3, dUnknownMethod.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(JsonRpcServer.MethodNotFoundCode, dUnknownMethod.RootElement.GetProperty("error").GetProperty("code").GetInt32())

        // 6. Invalid params: event missing "type" -> -32602 Invalid Params (NOT -32700!)
        let rMissingType = await session.SendRpcRequestAsync(4, "event.roundtrip", "{\"id\":\"e1\",\"timestamp\":\"t\",\"parentId\":null,\"data\":{}}", defaultTimeout)
        using let dMissingType = JsonDocument.Parse(ReadOnlyMemory[uint8](rMissingType))
        Assert.Equal(4, dMissingType.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(JsonRpcServer.InvalidParamsCode, dMissingType.RootElement.GetProperty("error").GetProperty("code").GetInt32())

        // 7. Invalid params: event missing "data" -> -32602 Invalid Params
        let rMissingData = await session.SendRpcRequestAsync(5, "event.roundtrip", "{\"id\":\"e1\",\"timestamp\":\"t\",\"parentId\":null,\"type\":\"session.start\"}", defaultTimeout)
        using let dMissingData = JsonDocument.Parse(ReadOnlyMemory[uint8](rMissingData))
        Assert.Equal(5, dMissingData.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(JsonRpcServer.InvalidParamsCode, dMissingData.RootElement.GetProperty("error").GetProperty("code").GetInt32())

        // 8. Invalid params: fidelity.inspect non-object payload -> -32602 Invalid Params
        let rBadInspect = await session.SendRpcRequestAsync(6, "fidelity.inspect", "{\"payload\":123}", defaultTimeout)
        using let dBadInspect = JsonDocument.Parse(ReadOnlyMemory[uint8](rBadInspect))
        Assert.Equal(6, dBadInspect.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(JsonRpcServer.InvalidParamsCode, dBadInspect.RootElement.GetProperty("error").GetProperty("code").GetInt32())

        // 9. Explicit "id": null is permitted by JSON-RPC 2.0 and must return a normal result with "id": null.
        let rNullId = await session.SendRawPayloadAsync("{\"jsonrpc\":\"2.0\",\"id\":null,\"method\":\"ping\"}", defaultTimeout)
        using let dNullId = JsonDocument.Parse(ReadOnlyMemory[uint8](rNullId))
        Assert.False(dNullId.RootElement.TryGetProperty("error", out _), "Explicit null request id must not return an error: ${dNullId.RootElement.GetRawText()}")
        Assert.Equal(JsonValueKind.Null, dNullId.RootElement.GetProperty("id").ValueKind)
        Assert.True(dNullId.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())

        // 10. Non-string/number/null "id" (e.g. boolean) -> -32600 Invalid Request with "id": null.
        let rBoolId = await session.SendRawPayloadAsync("{\"jsonrpc\":\"2.0\",\"id\":true,\"method\":\"ping\"}", defaultTimeout)
        using let dBoolId = JsonDocument.Parse(ReadOnlyMemory[uint8](rBoolId))
        Assert.Equal(JsonValueKind.Null, dBoolId.RootElement.GetProperty("id").ValueKind)
        Assert.Equal(JsonRpcServer.InvalidRequestCode, dBoolId.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        Assert.Contains("string, number, or null", dBoolId.RootElement.GetProperty("error").GetProperty("message").GetString() ?? "", StringComparison.Ordinal)

        // 11. Valid JSON-RPC 2.0 notification (omitted "id") produces no reply; subsequent ping replies cleanly with id=7.
        await session.SendRawNotificationAsync("{\"jsonrpc\":\"2.0\",\"method\":\"notify.noop\"}", defaultTimeout)
        let rPing = await session.SendRpcRequestAsync(7, "ping", nil, defaultTimeout)
        using let dPing = JsonDocument.Parse(ReadOnlyMemory[uint8](rPing))
        Assert.Equal(7, dPing.RootElement.GetProperty("id").GetInt32())
        Assert.True(dPing.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func OutboundFrameBodySizeCap_ReturnsBoundedInternalErrorInsteadOfOversizedFrame(mode JsonRuntimeMode) Task {
        // Construct a valid inbound event.roundtrip request just under 16 MiB (accepted by the inbound framer),
        // whose wrapped event.roundtrip response exceeds ContentLengthFramer.MaxBodyBytes (16 MiB).
        let prefix = "{\"id\":\"e-big\",\"timestamp\":\"2026-12-17T00:00:00Z\",\"parentId\":null,\"type\":\"custom.huge\",\"data\":{\"blob\":\""
        let suffix = "\"}}"
        let rpcOverhead = "{\"jsonrpc\":\"2.0\",\"id\":99,\"method\":\"event.roundtrip\",\"params\":}".Length
        let fillerLen = ContentLengthFramer.MaxBodyBytes - rpcOverhead - prefix.Length - suffix.Length - 8
        let hugeEventParams = prefix + String('a', fillerLen) + suffix
        Assert.True(
            Encoding.UTF8.GetByteCount("{\"jsonrpc\":\"2.0\",\"id\":99,\"method\":\"event.roundtrip\",\"params\":$hugeEventParams}") <= ContentLengthFramer.MaxBodyBytes,
            "Inbound request must fit within MaxBodyBytes."
        )

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)
        let reply = await session.SendRpcRequestAsync(99, "event.roundtrip", hugeEventParams, TimeSpan.FromSeconds(60))

        using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply))
        let root = doc.RootElement
        Assert.Equal(99, root.GetProperty("id").GetInt32())
        Assert.False(root.TryGetProperty("result", out _), "Oversized response must be replaced by a bounded -32603 error.")
        let err = root.GetProperty("error")
        Assert.Equal(JsonRpcServer.InternalErrorCode, err.GetProperty("code").GetInt32())
        Assert.Contains("exceeds maximum body size", err.GetProperty("message").GetString() ?? "", StringComparison.Ordinal)

        // Verify the connection remains healthy for subsequent requests.
        let pingReply = await session.SendRpcRequestAsync(100, "ping", nil, defaultTimeout)
        using let pingDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](pingReply))
        Assert.True(pingDoc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func OutboundFrameBodySizeCap_HugeStringIdNear16MiB_ReturnsBoundedErrorAndKeepsConnectionAlive(mode JsonRuntimeMode) Task {
        // Construct a valid inbound ping request near 16 MiB whose string id alone exceeds the admitted error budget.
        let prefix = "{\"jsonrpc\":\"2.0\",\"id\":\""
        let suffix = "\",\"method\":\"ping\"}"
        let hugeIdLen = ContentLengthFramer.MaxBodyBytes - prefix.Length - suffix.Length - 16
        let hugeIdPing = prefix + String('x', hugeIdLen) + suffix
        Assert.True(
            Encoding.UTF8.GetByteCount(hugeIdPing) <= ContentLengthFramer.MaxBodyBytes,
            "Inbound huge-id ping must fit within MaxBodyBytes."
        )

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)
        let reply = await session.SendRawPayloadAsync(hugeIdPing, TimeSpan.FromSeconds(60))

        Assert.True(reply.Length <= ContentLengthFramer.MaxBodyBytes)
        using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply))
        let root = doc.RootElement
        Assert.Equal(JsonValueKind.Null, root.GetProperty("id").ValueKind)
        Assert.False(root.TryGetProperty("result", out _))
        Assert.Equal(JsonRpcServer.InvalidRequestCode, root.GetProperty("error").GetProperty("code").GetInt32())

        // Connection must stay alive (must not throw in EncodeFrame and terminate).
        let pingReply = await session.SendRpcRequestAsync(101, "ping", nil, defaultTimeout)
        using let pingDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](pingReply))
        Assert.Equal(101, pingDoc.RootElement.GetProperty("id").GetInt32())
        Assert.True(pingDoc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Fact
    public async func SmallMaxOutboundBodyBytes_HugeStringIdAndOversizedReplies_StayBoundedWithoutTerminating() Task {
        let cap int32 = 256
        using let dummyIn = MemoryStream()
        using let dummyOut = MemoryStream()
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> {
            let _ = JsonRpcServer(dummyIn, dummyOut, JsonRpcServer.MinOutboundBodyBytes - 1)
        })

        let hugeId = String('i', 400)
        let hugeMethod = String('m', 400)
        let hugePayload = String('p', 400)
        let frames = [][]uint8{
            ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"$hugeId\",\"method\":\"ping\"}")),
            ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"id-fit-1\",\"method\":\"fidelity.roundtrip\",\"params\":{\"blob\":\"$hugePayload\"}}")),
            ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":5,\"method\":\"$hugeMethod\"}")),
            ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":42,\"method\":\"ping\"}"))
        }

        using let inputMs = MemoryStream()
        for f in frames {
            inputMs.Write(f, 0, f.Length)
        }
        inputMs.Position = 0L

        using let outputMs = MemoryStream()
        let server = JsonRpcServer(inputMs, outputMs, cap)
        let exitCode = await server.RunAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(0, exitCode)

        let replies = List[[]uint8]()
        var seq = ReadOnlySequence[uint8](outputMs.ToArray())
        while seq.Length > 0L {
            let outcome = ContentLengthFramer.TryReadFrame(seq)
            Assert.Equal(FrameReadStatus.FrameReady, outcome.Status)
            let body = outcome.Payload!!
            Assert.True(body.Length <= cap, "Every outbound reply (${body.Length} bytes) must respect configured maxOutboundBodyBytes ($cap).")
            replies.Add(body)
            seq = outcome.Remaining
        }

        Assert.Equal(4, replies.Count)

        // 1. Huge string id rejected with bounded -32600 and id: null.
        using let d0 = JsonDocument.Parse(ReadOnlyMemory[uint8](replies[0]))
        Assert.Equal(JsonValueKind.Null, d0.RootElement.GetProperty("id").ValueKind)
        Assert.Equal(JsonRpcServer.InvalidRequestCode, d0.RootElement.GetProperty("error").GetProperty("code").GetInt32())

        // 2. Oversized result with admitted id falls back to bounded -32603 preserving id.
        using let d1 = JsonDocument.Parse(ReadOnlyMemory[uint8](replies[1]))
        Assert.Equal("id-fit-1", d1.RootElement.GetProperty("id").GetString())
        Assert.Equal(JsonRpcServer.InternalErrorCode, d1.RootElement.GetProperty("error").GetProperty("code").GetInt32())

        // 3. Oversized error reply (huge method name) falls back to bounded -32603 preserving id.
        using let d2 = JsonDocument.Parse(ReadOnlyMemory[uint8](replies[2]))
        Assert.Equal(5, d2.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(JsonRpcServer.InternalErrorCode, d2.RootElement.GetProperty("error").GetProperty("code").GetInt32())

        // 4. Subsequent normal ping succeeds on the same connection.
        using let d3 = JsonDocument.Parse(ReadOnlyMemory[uint8](replies[3]))
        Assert.Equal(42, d3.RootElement.GetProperty("id").GetInt32())
        Assert.True(d3.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
    }

    @Fact
    public func ContentLengthFramer_RejectsOutboundBodyOverMaxBodyBytes() {
        let oversized = [ContentLengthFramer.MaxBodyBytes + 1]uint8
        Assert.False(ContentLengthFramer.TryEncodeFrame(oversized, out let frame, out let err))
        Assert.True(frame == nil)
        Assert.Contains("exceeds maximum body size", err ?? "", StringComparison.Ordinal)
        let _ = Assert.Throws[InvalidOperationException](() -> { let _ = ContentLengthFramer.EncodeFrame(oversized) })
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func WriterFault_BrokenStdoutPipe_ExitsPromptlyWithoutFurtherStdinBytes(mode JsonRuntimeMode) Task {
        let invocation = fixture.GetInvocation(mode)
        let psi = ProcessStartInfo()
        psi.FileName = invocation.FileName
        psi.WorkingDirectory = fixture.RepoRoot
        psi.UseShellExecute = false
        psi.CreateNoWindow = true
        psi.RedirectStandardInput = true
        psi.RedirectStandardOutput = true
        psi.RedirectStandardError = true
        for arg in invocation.Arguments {
            psi.ArgumentList.Add(arg)
        }

        using let proc = Process.Start(psi)!!
        let stderrTask = proc.StandardError.ReadToEndAsync()

        try {
            // Close the parent's read end of stdout immediately so the child's first stdout write fails with EPIPE / broken pipe,
            // while intentionally keeping stdin OPEN with no further bytes sent after one small ping request.
            proc.StandardOutput.Close()

            let pingPayload = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}")
            let frame = ContentLengthFramer.EncodeFrame(pingPayload)
            await proc.StandardInput.BaseStream.WriteAsync(ReadOnlyMemory[uint8](frame))
            await proc.StandardInput.BaseStream.FlushAsync()

            using let exitCts = CancellationTokenSource(TimeSpan.FromSeconds(10))
            await proc.WaitForExitAsync(exitCts.Token)

            let stderrText = await stderrTask.WaitAsync(TimeSpan.FromSeconds(5))
            Assert.Equal(1, proc.ExitCode)
            Assert.Contains("WRITER_ERROR=", stderrText, StringComparison.Ordinal)
        } finally {
            try {
                if !proc.HasExited {
                    proc.Kill(true)
                }
            } catch (Exception) { }
        }
    }

    @Fact
    public async func WriterFault_InProcessBlockingStdinStream_ExitsPromptlyWithCode1() Task {
        let pingFrame = ContentLengthFramer.EncodeFrame(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}")
        )
        using let blockingStdin = BlockingAfterPayloadReadStream(pingFrame)
        using let faultingStdout = FaultingWriteStream()

        let server = JsonRpcServer(blockingStdin, faultingStdout)
        try {
            let exitCode = await server.RunAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(5))
            Assert.Equal(1, exitCode)
        } finally {
            blockingStdin.Release()
        }
    }

    @Fact
    public async func CallerCancellation_BlockedStdinAndHealthyStdout_ExitsPromptlyWithCode0() Task {
        let ping = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}")
        using let stdin = BlockingAfterPayloadReadStream(ContentLengthFramer.EncodeFrame(ping))
        using let stdout = MemoryStream()
        using let caller = CancellationTokenSource()
        let timeout = TimeSpan.FromSeconds(5)
        let run = JsonRpcServer(stdin, stdout).RunAsync(caller.Token)
        try {
            await stdin.Blocked.WaitAsync(timeout)
            caller.Cancel()
            Assert.Equal(0, await run.WaitAsync(timeout))
            Assert.Contains("\"pong\":true", Encoding.UTF8.GetString(stdout.ToArray()), StringComparison.Ordinal)
        } finally {
            stdin.Release()
        }
    }

    @Fact
    public func JsonFidelity_ProgrammaticLoneSurrogateKeys_PreserveEscapesAndNestedValues() {
        let obj = JsonObject()
        let nested = JsonObject()
        nested["low" + string([]char{char(0xDC00)})] = JsonValue.Create(uint64.MaxValue)
        obj[string([]char{char(0xD800)})] = nested
        obj["\\uD800"] = nil

        Assert.Equal(
            "{\"\\uD800\":{\"low\\uDC00\":18446744073709551615},\"\\\\uD800\":null}",
            Encoding.UTF8.GetString(JsonFidelityCodec.WriteNodeToUtf8Bytes(obj))
        )
    }

    @Fact
    public func JsonFidelity_ProgrammaticLoneSurrogateString_EncodesEscapedWithoutThrowing() {
        let obj = JsonObject()
        let loneHigh = string([]char{char(0xD800)})
        let loneLow = string([]char{char(0xDC00)})
        obj["loneHigh"] = JsonValue.Create(loneHigh)
        obj["loneLow"] = JsonValue.Create(loneLow)
        obj["min64"] = JsonValue.Create(int64.MinValue)
        obj["maxu64"] = JsonValue.Create(uint64.MaxValue)
        obj["explicitNull"] = nil

        let utf8 = JsonFidelityCodec.WriteNodeToUtf8Bytes(obj)
        let json = Encoding.UTF8.GetString(utf8)
        Assert.Equal(
            "{\"loneHigh\":\"\\uD800\",\"loneLow\":\"\\uDC00\",\"min64\":-9223372036854775808,\"maxu64\":18446744073709551615,\"explicitNull\":null}",
            json
        )

        // Empirically verify that unguarded STJ JsonNode.ToJsonString() throws on lone surrogates,
        // while both JsonFidelityCodec.RoundTripUtf8 (JsonNode) and RoundTripDocumentUtf8 (JsonDocument) succeed identically.
        let rawInputBytes = Encoding.UTF8.GetBytes("{\"loneHigh\":\"\\ud800\",\"min64\":-9223372036854775808,\"maxu64\":18446744073709551615}")
        let rawNode = JsonNode.Parse(ReadOnlySpan[uint8](rawInputBytes))!!
        let ex = Assert.Throws[InvalidOperationException](() -> { let _ = rawNode.ToJsonString() })
        Assert.Contains("incomplete UTF-16", ex.Message, StringComparison.OrdinalIgnoreCase)

        let viaNode = JsonFidelityCodec.RoundTripUtf8(ReadOnlySpan[uint8](rawInputBytes))
        let viaDoc = JsonFidelityCodec.RoundTripDocumentUtf8(ReadOnlyMemory[uint8](rawInputBytes))
        Assert.Equal(viaNode, viaDoc)
        Assert.Equal(Encoding.UTF8.GetString(rawInputBytes), Encoding.UTF8.GetString(viaNode))
    }

    @Fact
    public func InputFixtures_AreStrictlySeparatedFromExpectedGoldens() {
        Assert.NotEqual(
            Path.GetFullPath(fixture.InputsRoot),
            Path.GetFullPath(fixture.GoldensRoot)
        )
        let _ = Assert.Throws[ArgumentException](() -> {
            let _ = fixture.ExpectedGoldenPath("events", "session.start.json")
        })

        let inputFiles = Directory.GetFiles(fixture.InputsRoot, "*.json", SearchOption.AllDirectories)
        let goldenFiles = Directory.GetFiles(fixture.GoldensRoot, "*.json", SearchOption.AllDirectories)
        Assert.True(inputFiles.Length >= 12)
        Assert.True(goldenFiles.Length >= 12)
        for golden in goldenFiles {
            Assert.True(
                golden.EndsWith(".expected.json", StringComparison.Ordinal),
                "Every file under goldens/ must end with '.expected.json': '$golden'."
            )
        }
    }

    @Fact
    public func GsgenOutputVerification_EmitsJsonSerializerContextGeneratedGSharpSources() {
        let artifactRoots = []string{fixture.JitArtifactsDir, fixture.AotArtifactsDir}
        let expectedFiles = []string{
            "SpikeJsonContext.g.gs",
            "SpikeJsonContext.GetJsonTypeInfo.g.gs",
            "SpikeJsonContext.SessionEventEnvelope.g.gs",
            "SpikeJsonContext.SessionStartData.g.gs",
            "SpikeJsonContext.UserMessageData.g.gs",
            "SpikeJsonContext.AssistantMessageData.g.gs",
            "SpikeJsonContext.ToolExecutionCompleteData.g.gs",
            "SpikeJsonContext.NativePolyEventBase.g.gs"
        }

        for root in artifactRoots {
            let gsgenFiles = Directory.GetFiles(root, "*.g.gs", SearchOption.AllDirectories)
                .Where(p -> p.Replace('\\', '/').Contains("/gsgen/", StringComparison.Ordinal))
                .ToArray()
            Assert.True(gsgenFiles.Length >= expectedFiles.Length, "Expected gsgen .g.gs outputs under '$root'.")

            for expectedName in expectedFiles {
                let match = gsgenFiles.FirstOrDefault(p -> string.Equals(Path.GetFileName(p), expectedName, StringComparison.Ordinal))
                Assert.True(match != nil, "Expected gsgen output '$expectedName' under '$root'.")
            }

            let contextPath = gsgenFiles.First(p -> string.Equals(Path.GetFileName(p), "SpikeJsonContext.g.gs", StringComparison.Ordinal))
            let contextSource = File.ReadAllText(contextPath, UTF8Encoding(false))
            Assert.Contains("System.Text.Json.SourceGeneration", contextSource, StringComparison.Ordinal)
            Assert.Contains("partial class SpikeJsonContext : JsonSerializerContext", contextSource, StringComparison.Ordinal)
            Assert.Contains("AllowOutOfOrderMetadataProperties: true", contextSource, StringComparison.Ordinal)

            let envelopePath = gsgenFiles.First(p -> string.Equals(Path.GetFileName(p), "SpikeJsonContext.SessionEventEnvelope.g.gs", StringComparison.Ordinal))
            let envelopeSource = File.ReadAllText(envelopePath, UTF8Encoding(false))
            Assert.Contains("SessionEventEnvelopeSerializeHandler", envelopeSource, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func ReflectionProbe_ThrowsInvalidOperationExceptionWhenReflectionDisabled(mode JsonRuntimeMode) Task {
        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)
        let replyBytes = await session.SendRpcRequestAsync(1, "probe.reflection", nil, defaultTimeout)

        using let replyDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](replyBytes))
        let root = replyDoc.RootElement
        Assert.False(root.TryGetProperty("result", out _), "Expected error response from probe.reflection, not result: ${root.GetRawText()}")
        Assert.True(root.TryGetProperty("error", out let errProp), "Expected 'error' object from probe.reflection.")

        Assert.Equal(JsonRpcServer.ReflectionDisabledErrorCode, errProp.GetProperty("code").GetInt32())
        let message = errProp.GetProperty("message").GetString() ?? ""
        Assert.Contains("InvalidOperationException", message, StringComparison.Ordinal)
        Assert.Contains("Reflection-based serialization has been disabled", message, StringComparison.Ordinal)

        let errData = errProp.GetProperty("data")
        Assert.Equal("System.InvalidOperationException", errData.GetProperty("exceptionType").GetString())
        Assert.False(errData.GetProperty("isReflectionEnabledByDefault").GetBoolean())

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Fact
    public async func JitAndNativeAot_ProduceByteIdenticalRpcResponses() Task {
        Assert.True(fixture.AotBinarySizeBytes > 0L, "Expected positive NativeAOT executable size.")

        let requests = List[(string, string?)]()
        requests.Add(("ping", nil))

        let eventInputs = []string{
            "session.start.json",
            "user.message.json",
            "assistant.message.json",
            "tool.execution_complete.json",
            "unknown.event.json",
            "unknown.noncanonical.json",
            "unknown.nested-fields.json",
            "out-of-order.known.json",
            "out-of-order.unknown.json"
        }
        for fileName in eventInputs {
            let content = File.ReadAllText(fixture.InputPath("events", fileName), UTF8Encoding(false)).Trim()
            requests.Add(("event.roundtrip", content))
        }

        let knownOoo = File.ReadAllText(fixture.InputPath("events", "out-of-order.known.json"), UTF8Encoding(false)).Trim()
        let unknownOoo = File.ReadAllText(fixture.InputPath("events", "out-of-order.unknown.json"), UTF8Encoding(false)).Trim()
        requests.Add(("probe.nativePolymorphism", "{\"knownOutOfOrder\":$knownOoo,\"unknownEvent\":$unknownOoo}"))

        let fidelityInputs = []string{
            "property-order.json",
            "missing-vs-null.json",
            "int64-uint64-bounds.json",
            "lone-surrogate.json"
        }
        for fileName in fidelityInputs {
            let content = File.ReadAllText(fixture.InputPath("fidelity", fileName), UTF8Encoding(false)).Trim()
            requests.Add(("fidelity.roundtrip", content))
        }

        requests.Add(("fidelity.roundtrip", "{\"\\ud800\":1}"))
        requests.Add(("probe.reflection", nil))

        using let jitSession = JsonProcessSession.Start(fixture.GetInvocation(JsonRuntimeMode.Jit), fixture.RepoRoot)
        using let aotSession = JsonProcessSession.Start(fixture.GetInvocation(JsonRuntimeMode.NativeAot), fixture.RepoRoot)

        var id = 1
        for req in requests {
            let (method, paramsJson) = req
            let jitReply = await jitSession.SendRpcRequestAsync(id, method, paramsJson, defaultTimeout)
            let aotReply = await aotSession.SendRpcRequestAsync(id, method, paramsJson, defaultTimeout)
            Assert.Equal(
                Encoding.UTF8.GetString(jitReply),
                Encoding.UTF8.GetString(aotReply)
            )
            Assert.Equal(jitReply, aotReply)
            id += 1
        }

        let jitExit = await jitSession.WaitForCleanExitAsync(defaultTimeout)
        let aotExit = await aotSession.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, jitExit.ExitCode)
        Assert.Equal(0, aotExit.ExitCode)
        Assert.Equal("", jitExit.StderrText)
        Assert.Equal("", aotExit.StderrText)
    }
}
