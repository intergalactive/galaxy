package Spike.S2.Tests

import Galaxy.Testing.Common
import Spike.S2.Json
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading.Tasks
import Xunit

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
        let cases = [](string, string, string){
            ("session.start.json", "SessionStartEvent", "session.start"),
            ("user.message.json", "UserMessageEvent", "user.message"),
            ("assistant.message.json", "AssistantMessageEvent", "assistant.message"),
            ("tool.execution_complete.json", "ToolExecutionCompleteEvent", "tool.execution_complete")
        }

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)
        var reqId = 1
        for entry in cases {
            let (fileName, expectedRuntimeType, expectedEventType) = entry
            let goldenPath = fixture.GoldenPath("events", fileName)
            let inputJson = File.ReadAllText(goldenPath, UTF8Encoding(false)).Trim()

            let replyBytes = await session.SendRpcRequestAsync(reqId, "event.roundtrip", inputJson, defaultTimeout)
            reqId += 1

            using let replyDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](replyBytes))
            let result = replyDoc.RootElement.GetProperty("result")
            Assert.Equal(expectedRuntimeType, result.GetProperty("runtimeType").GetString())
            Assert.Equal(expectedEventType, result.GetProperty("eventType").GetString())
            Assert.False(result.GetProperty("isUnknown").GetBoolean())

            let roundTrippedEventJson = result.GetProperty("event").GetRawText() + "\n"
            GoldenAssert.MatchesFile(goldenPath, roundTrippedEventJson)
        }

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func UnknownEvent_PreservesTypeDiscriminatorAndRawDataPayload(mode JsonRuntimeMode) Task {
        let goldenPath = fixture.GoldenPath("events", "unknown.event.json")
        let inputJson = File.ReadAllText(goldenPath, UTF8Encoding(false)).Trim()

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)
        let replyBytes = await session.SendRpcRequestAsync(1, "event.roundtrip", inputJson, defaultTimeout)

        using let replyDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](replyBytes))
        let result = replyDoc.RootElement.GetProperty("result")
        Assert.Equal("UnknownSessionEvent", result.GetProperty("runtimeType").GetString())
        Assert.Equal("custom.future_event.v2", result.GetProperty("eventType").GetString())
        Assert.True(result.GetProperty("isUnknown").GetBoolean())

        let roundTrippedEventJson = result.GetProperty("event").GetRawText() + "\n"
        GoldenAssert.MatchesFile(goldenPath, roundTrippedEventJson)

        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.Equal("", exit.StderrText)
    }

    @Theory
    @InlineData(JsonRuntimeMode.Jit)
    @InlineData(JsonRuntimeMode.NativeAot)
    public async func UnknownNestedFields_IgnoredAtEveryLevel(mode JsonRuntimeMode) Task {
        let inputPath = fixture.GoldenPath("events", "unknown.nested-fields.input.json")
        let expectedPath = fixture.GoldenPath("events", "unknown.nested-fields.expected.json")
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
        let knownInput = File.ReadAllText(fixture.GoldenPath("events", "out-of-order.known.input.json"), UTF8Encoding(false)).Trim()
        let knownExpectedPath = fixture.GoldenPath("events", "out-of-order.known.expected.json")
        let unknownInput = File.ReadAllText(fixture.GoldenPath("events", "out-of-order.unknown.input.json"), UTF8Encoding(false)).Trim()
        let unknownExpectedPath = fixture.GoldenPath("events", "out-of-order.unknown.expected.json")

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
    public async func NativePolymorphismProbe_EmpiricallyProvesStjDropsUnknownTypeAndCollisionsThrow(mode JsonRuntimeMode) Task {
        let knownOutOfOrder = File.ReadAllText(fixture.GoldenPath("events", "out-of-order.known.input.json"), UTF8Encoding(false)).Trim()
        let unknownEvent = File.ReadAllText(fixture.GoldenPath("events", "out-of-order.unknown.input.json"), UTF8Encoding(false)).Trim()
        let paramsJson = "{\"knownOutOfOrder\":$knownOutOfOrder,\"unknownEvent\":$unknownEvent}"

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)
        let replyBytes = await session.SendRpcRequestAsync(1, "probe.nativePolymorphism", paramsJson, defaultTimeout)

        using let replyDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](replyBytes))
        let result = replyDoc.RootElement.GetProperty("result")

        // Native STJ @JsonPolymorphic with AllowOutOfOrderMetadataProperties=true matches known out-of-order events,
        // but @JsonExtensionData leaks unknown envelope fields on known events.
        Assert.Equal("NativeSessionStartEvent", result.GetProperty("knownRuntimeType").GetString())
        Assert.True(result.GetProperty("knownOutOfOrderMatched").GetBoolean())
        Assert.Equal(1, result.GetProperty("knownExtensionDataKeyCount").GetInt32())

        // On unknown events, IgnoreUnrecognizedTypeDiscriminators=true falls back to the base class,
        // but STJ silently drops the unrecognized "type" discriminator (not present in ExtensionData or reserialized JSON).
        Assert.Equal("NativePolyEventBase", result.GetProperty("unknownRuntimeType").GetString())
        Assert.False(result.GetProperty("unknownExtensionDataHasType").GetBoolean())
        Assert.True(result.GetProperty("unknownExtensionDataHasData").GetBoolean())
        Assert.False(result.GetProperty("unknownReserializedHasType").GetBoolean())

        // Declaring @JsonPropertyName("type") alongside @JsonPolymorphic(TypeDiscriminatorPropertyName="type") throws.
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
        let goldenPath = fixture.GoldenPath("fidelity", "property-order.json")
        let inputJson = File.ReadAllText(goldenPath, UTF8Encoding(false)).Trim()

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)

        let rtReply = await session.SendRpcRequestAsync(1, "fidelity.roundtrip", inputJson, defaultTimeout)
        using let rtDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](rtReply))
        GoldenAssert.MatchesFile(goldenPath, rtDoc.RootElement.GetProperty("result").GetRawText() + "\n")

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
        let goldenPath = fixture.GoldenPath("fidelity", "missing-vs-null.json")
        let inputJson = File.ReadAllText(goldenPath, UTF8Encoding(false)).Trim()

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)

        let rtReply = await session.SendRpcRequestAsync(1, "fidelity.roundtrip", inputJson, defaultTimeout)
        using let rtDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](rtReply))
        GoldenAssert.MatchesFile(goldenPath, rtDoc.RootElement.GetProperty("result").GetRawText() + "\n")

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
        let goldenPath = fixture.GoldenPath("fidelity", "int64-uint64-bounds.json")
        let inputJson = File.ReadAllText(goldenPath, UTF8Encoding(false)).Trim()

        using let session = JsonProcessSession.Start(fixture.GetInvocation(mode), fixture.RepoRoot)

        let rtReply = await session.SendRpcRequestAsync(1, "fidelity.roundtrip", inputJson, defaultTimeout)
        using let rtDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](rtReply))
        GoldenAssert.MatchesFile(goldenPath, rtDoc.RootElement.GetProperty("result").GetRawText() + "\n")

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
    public async func JsonFidelity_LoneSurrogateEscapes_RoundTripCleanly(mode JsonRuntimeMode) Task {
        let inputPath = fixture.GoldenPath("fidelity", "lone-surrogate.input.json")
        let expectedPath = fixture.GoldenPath("fidelity", "lone-surrogate.expected.json")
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
            "unknown.nested-fields.input.json",
            "out-of-order.known.input.json",
            "out-of-order.unknown.input.json"
        }
        for fileName in eventInputs {
            let content = File.ReadAllText(fixture.GoldenPath("events", fileName), UTF8Encoding(false)).Trim()
            requests.Add(("event.roundtrip", content))
        }

        let knownOoo = File.ReadAllText(fixture.GoldenPath("events", "out-of-order.known.input.json"), UTF8Encoding(false)).Trim()
        let unknownOoo = File.ReadAllText(fixture.GoldenPath("events", "out-of-order.unknown.input.json"), UTF8Encoding(false)).Trim()
        requests.Add(("probe.nativePolymorphism", "{\"knownOutOfOrder\":$knownOoo,\"unknownEvent\":$unknownOoo}"))

        let fidelityInputs = []string{
            "property-order.json",
            "missing-vs-null.json",
            "int64-uint64-bounds.json",
            "lone-surrogate.input.json"
        }
        for fileName in fidelityInputs {
            let content = File.ReadAllText(fixture.GoldenPath("fidelity", fileName), UTF8Encoding(false)).Trim()
            requests.Add(("fidelity.roundtrip", content))
        }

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
