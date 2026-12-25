package Galaxy.Base.Tests

import Galaxy.Base.Network
import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Text
import System.Text.Json
import Xunit

public class AnthropicStreamTests {
    private const OpaqueToolMember string = "\"\\uD800\": \"\\uD800\""
    private const NativeToolMembers string = "\"type\": \"tool_use\", \"\\u0069d\" : \"old id\", " +
        "\"name\": \"read\", \"input\": { \"id\": \"old id\" }"

    @Fact
    public func ReducesNamedTextEvents() {
        let (chunks, result) = Read("text")
        Assert.Equal(4, chunks.Count)
        Assert.True(chunks[0].MessageStart)
        Assert.False(chunks[0].TokenEvent)
        Assert.True(chunks[1].TokenEvent)
        Assert.False(chunks[1].CarriesOutput)
        Assert.Equal("Hello", chunks[2].Content)
        Assert.Equal(" world!", chunks[3].Content)
        Assert.Equal(7L, chunks[3].Size)
        let completion = result.Completion
        Assert.Equal("msg_text", completion.Id)
        Assert.Equal("Hello world!", Assert.IsType[TextContent](completion.Choices[0].Message.Content).Value)
        Assert.Equal(ProviderReportedUsage(11L, 4L), completion.ProviderReportedUsage)
        let wire = result.WireResponse
        Assert.Equal("replacement", wire.GetProperty("input_transformations")[0].GetProperty("type").GetString())
        Assert.Equal(JsonValueKind.Null, wire.GetProperty("stop_sequence").ValueKind)
        Assert.Equal("other", wire.GetProperty("stop_details").GetProperty("type").GetString())
        Assert.False(wire.TryGetProperty("galaxy_salvaged_tool_input_ids", out let _))
    }

    @Fact
    public func StreamsThinkingAndToolsAndNormalizesUsage() {
        let (chunks, result) = Read("thinking-tool")
        Assert.Equal(6, chunks.Count)
        Assert.Equal("Check it.", chunks[1].ReasoningContent)
        Assert.Equal(StreamOutput.Reasoning, chunks[1].Output)
        Assert.True(chunks[2].TokenEvent)
        Assert.False(chunks[2].CarriesOutput)
        Assert.Equal(ToolCallDelta("call_read", "{\"path\":", "read", "function"), Assert.Single(chunks[3].ToolCallDeltas))
        Assert.Equal(12L, chunks[3].Size)
        Assert.Equal("\"test\"}", Assert.Single(chunks[4].ToolCallDeltas).InputDelta)
        Assert.Equal(7L, chunks[4].Size)
        Assert.Equal("Next", chunks[5].Content)
        let completion = result.Completion
        let choice = completion.Choices[0]
        Assert.Equal("tool_calls", choice.FinishReason)
        Assert.Equal("Check it.", choice.Message.ReasoningText)
        let envelope = choice.Message.ReasoningBlocks!!
        Assert.Equal("anthropic-messages", envelope.Provider)
        Assert.Equal("exact-sig", Assert.Single(envelope.Blocks).GetProperty("signature").GetString())
        Assert.Equal("call_read", envelope.OrderedBlocks!![1].GetProperty("id").GetString())
        Assert.Equal("test", envelope.OrderedBlocks!![3].GetProperty("input").GetProperty("query").GetString())
        Assert.Equal("srv_search", envelope.OrderedBlocks!![4].GetProperty("tool_use_id").GetString())
        Assert.Equal("{\"path\":\"test\"}", Assert.IsType[FunctionInput](Assert.Single(result.RunnableTools).Input).Arguments)
        Assert.Equal(ProviderReportedUsage(4L, 10L, 3L, 2L, 6L), completion.ProviderReportedUsage)
        let usage = completion.Usage.Value
        Assert.Equal(9L, usage.GetProperty("prompt_tokens").GetInt64())
        Assert.Equal(10L, usage.GetProperty("completion_tokens").GetInt64())
        let details = usage.GetProperty("prompt_tokens_details")
        Assert.Equal(3L, details.GetProperty("cached_tokens").GetInt64())
        Assert.Equal(2L, details.GetProperty("cache_creation_tokens").GetInt64())
        Assert.Equal("5m", details.GetProperty("cache_creation_ttl").GetString())
        Assert.Equal(6L, usage.GetProperty("completion_tokens_details").GetProperty("reasoning_tokens").GetInt64())
        let providerUsage = result.WireResponse.GetProperty("usage")
        Assert.Equal(1, providerUsage.GetProperty("server_tool_use").GetProperty("web_search_requests").GetInt32())
        Assert.False(providerUsage.TryGetProperty("iterations", out let _))
    }

    @Fact
    public func AppendsCitationsWithoutExtraChunks() {
        let (chunks, result) = Read("citations")
        Assert.Equal(3, chunks.Count)
        Assert.Equal("A and B", chunks[2].Content)
        let message = result.Completion.Choices[0].Message
        let block = Assert.Single(message.ReasoningBlocks!!.OrderedBlocks!!)
        Assert.Equal("A and B", Assert.IsType[TextContent](message.Content).Value)
        Assert.Equal("A", block.GetProperty("citations")[0].GetProperty("cited_text").GetString())
        Assert.Equal("B", block.GetProperty("citations")[1].GetProperty("cited_text").GetString())
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public func InterruptedProgressNeverDisplaysAndReplaysByteForByte(updates bool) {
        let (chunks, result) = Read("interruption", ProgressPolicy(updates))
        for chunk in chunks {
            Assert.Null(chunk.Content)
            Assert.Null(chunk.ReasoningContent)
        }
        Assert.Empty(result.RunnableTools)
        let failure = Assert.Single(result.ToolFailures)
        Assert.Equal("call_read", failure.ToolCallId)
        let expected = "The output-token budget ran out while generating the arguments for 'read', so the incomplete arguments were discarded. " +
            "**The tool call did not run, and nothing changed.** " +
            "Do not repeat the identical call, because it would be cut off again. " +
            "Instead, break the work into several smaller calls, for example by writing an initial portion and adding the remainder through later edits."
        Assert.Equal(expected, InterfaceStrings.Format("S18-021", []StringSlot{StringSlot("tool name", "read")}))
        Assert.Equal(expected, Assert.IsType[TextContent](failure.Content).Value)
        let wire = result.WireResponse
        Assert.Equal("call_read", wire.GetProperty("galaxy_salvaged_tool_input_ids")[0].GetString())
        let original = wire.GetProperty("content")[1]
        Assert.Equal(AnthropicThinkingPolicy.InterruptionSentinel, original.GetProperty("thinking").GetString())
        Assert.Equal("\"This p\\u0061rt of the response was interrupted before it finished.\"", original.GetProperty("thinking").GetRawText())
        Assert.Equal("\"sig\\/+\"", original.GetProperty("signature").GetRawText())
        let canonical = Render(writer -> result.Completion.Write(writer))
        let assistant = CanonicalMessageJson.Read(canonical.GetProperty("choices")[0].GetProperty("message"))
        let next = Render(writer -> {
            writer.WriteStartObject()
            writer.WriteStartArray("messages")
            writer.WriteStartObject()
            writer.WriteString("role", "assistant")
            Assert.True(AnthropicResponse.TryWriteReplayContent(writer, assistant))
            writer.WriteEndObject()
            writer.WriteEndArray()
            writer.WriteEndObject()
        })
        let sent = JsonElement.Parse(ProviderRequestJson.Serialize(next, true))
        Assert.Equal(original.GetRawText(), sent.GetProperty("messages")[0].GetProperty("content")[1].GetRawText())
        Assert.Equal("{}", sent.GetProperty("messages")[0].GetProperty("content")[0].GetProperty("input").GetRawText())
        Assert.False(result.Completion.Usage.Value.TryGetProperty("prompt_tokens", out let _))
    }

    @Theory
    @InlineData("thinking", "", false, "max_tokens", false)
    @InlineData("thinking", " ", true, "max_tokens", true)
    @InlineData("text", "", true, "max_tokens", true)
    @InlineData("thinking", "", false, "end_turn", false)
    @InlineData("thinking", "", true, "end_turn", false)
    @InlineData("thinking", "", false, "tool_use", false)
    @InlineData("thinking", "", true, "tool_use", false)
    @InlineData("thinking", " ", true, "tool_use", true)
    public func OnlyExactThinkingInterruptionIsSkipped(kind string, suffix string, closeTool bool, stop string, runnable bool) {
        let reducer = AnthropicStreamReducer("stream", ProgressPolicy())
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"t\",\"name\":\"read\",\"input\":{}}}")
        let _ = Event(reducer, "content_block_delta", "{\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\\\"test\\\",\"}}")
        if closeTool { let _ = Event(reducer, "content_block_stop", "{\"index\":0}") }
        let text = AnthropicThinkingPolicy.InterruptionSentinel + suffix
        let _ = Event(reducer, "content_block_start", "{\"index\":1,\"content_block\":{\"type\":\"" + kind +
            "\",\"" + kind + "\":\"" + text + "\"}}")
        let _ = Event(reducer, "content_block_stop", "{\"index\":1}")
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"" + stop + "\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        let result = reducer.Finish()
        if runnable {
            Assert.Single(result.RunnableTools)
            Assert.Empty(result.ToolFailures)
        } else {
            Assert.Empty(result.RunnableTools)
            if stop == "max_tokens" {
                Assert.Contains("The tool call did not run", Assert.IsType[TextContent](Assert.Single(result.ToolFailures).Content).Value)
            } else {
                Assert.Empty(result.ToolFailures)
                let raw = result.WireResponse.GetProperty("content")
                let assistant = result.Completion.Choices[0].Message
                let replay = Render(writer -> {
                    writer.WriteStartObject()
                    Assert.True(AnthropicResponse.TryWriteReplayContent(writer, assistant))
                    writer.WriteEndObject()
                }).GetProperty("content")
                Assert.Equal("test", raw[0].GetProperty("input").GetProperty("path").GetString())
                Assert.Equal(raw.GetRawText(), replay.GetRawText())
            }
        }
    }

    @Fact
    public func CompleteToolCallWithoutInterruptionIsRunnable() {
        let result = FinishToolInput("{\"type\":\"tool_use\",\"id\":\"t\",\"name\":\"read\",\"input\":{}}",
            "{\"path\":\"test\"}")
        Assert.Equal("t", Assert.Single(result.RunnableTools).Id)
        Assert.Empty(result.ToolFailures)
    }

    @Fact
    public func ReplaysRawThinkingFragmentsAcrossSplitSurrogates() {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\\u0061\\/\"}}")
        let first = Event(reducer, "content_block_delta", "{\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"\\uD83D\"}}")
        Assert.Null(Assert.Single(first).ReasoningContent)
        let second = Event(reducer, "content_block_delta", "{\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"\\uDE00\"}}")
        Assert.Equal("😀", Assert.Single(second).ReasoningContent)
        let _ = Event(reducer, "content_block_stop", "{\"index\":0}")
        let _ = Event(reducer, "message_stop", "{}")
        let assistant = reducer.Finish().Completion.Choices[0].Message
        Assert.Equal("a/😀", assistant.ReasoningText)
        let replay = Render(writer -> {
            writer.WriteStartObject()
            Assert.True(AnthropicResponse.TryWriteReplayContent(writer, assistant))
            writer.WriteEndObject()
        })
        Assert.Equal("\"\\u0061\\/\\uD83D\\uDE00\"", replay.GetProperty("content")[0].GetProperty("thinking").GetRawText())
    }

    @Fact
    public func ReplaysRemappedToolIdsWithoutChangingSignedBlocks() {
        let (_, first) = Read("interruption", ProgressPolicy())
        let assistant = first.Completion.Choices[0].Message
        let history = []CanonicalMessage{assistant, Assert.Single(first.ToolFailures), assistant, Assert.Single(first.ToolFailures)}
        let mapped = ToolCallIds.Remap(history, ClientKind.Anthropic)
        let original = assistant.ReasoningBlocks!!.OrderedBlocks!!
        Assert.Equal("call_read", mapped[0].ToolCalls!![0].Id)
        Assert.Equal("call_read", mapped[1].ToolCallId)
        let newId = Assert.Single(mapped[2].ToolCalls!!).Id
        Assert.NotEqual("call_read", newId)
        Assert.Equal(newId, mapped[3].ToolCallId)
        let replay = Render(writer -> {
            writer.WriteStartObject()
            Assert.True(AnthropicResponse.TryWriteReplayContent(writer, mapped[2]))
            writer.WriteEndObject()
        }).GetProperty("content")
        Assert.Equal(newId, replay[0].GetProperty("id").GetString())
        Assert.Equal(original[0].GetProperty("input").GetRawText(), replay[0].GetProperty("input").GetRawText())
        Assert.Equal(original[1].GetRawText(), replay[1].GetRawText())
        Assert.Equal("call_read", original[0].GetProperty("id").GetString())
    }

    @Fact
    public func ReplaysRemappedToolIdsAfterCanonicalHistoryRoundTrip() {
        let signed = "{ \"type\": \"thinking\", \"thinking\": \"\\u0061\\/\", \"signature\": \"\\u0073ig\" }"
        let nativeCall = "{ " + OpaqueToolMember + ", " + NativeToolMembers + " }"
        let envelope = "{ \"provider\": \"anthropic-messages\", \"\\uD800\": { \"id\": \"old id\" }, " +
            "\"blocks\": [" + signed + "], \"ordere\\u0064Blocks\" : [ " + signed + ",\n " + nativeCall + " ] }"
        let assistant = CanonicalMessageJson.Read(JsonElement.Parse(
            "{\"role\":\"assistant\",\"content\":null,\"tool_calls\":[{\"id\":\"old id\",\"type\":\"function\"," +
            "\"function\":{\"name\":\"read\",\"arguments\":\"{}\"}}],\"reasoningBlocks\":" + envelope + "}"))
        let result = CanonicalMessageJson.Read(JsonElement.Parse("{\"role\":\"tool\",\"tool_call_id\":\"old id\",\"content\":\"ok\"}"))
        let mapped = ToolCallIds.Remap([]CanonicalMessage{assistant, result}, ClientKind.Anthropic)
        let saved = Render(writer -> {
            writer.WriteStartArray()
            for message in mapped { CanonicalMessageJson.Write(writer, message) }
            writer.WriteEndArray()
        })
        let restored = CanonicalMessageJson.Read(saved[0])
        let restoredResult = CanonicalMessageJson.Read(saved[1])
        let newId = Assert.Single(restored.ToolCalls!!).Id
        Assert.NotEqual("old id", newId)
        let expectedCall = nativeCall.Replace("\"\\u0069d\" : \"old id\"", "\"\\u0069d\" : \"" + newId + "\"")
        Assert.Equal(envelope.Replace(nativeCall, expectedCall), restored.ReasoningBlocks!!.Raw.Value.GetRawText())
        let replay = Render(writer -> {
            writer.WriteStartObject()
            Assert.True(AnthropicResponse.TryWriteReplayContent(writer, restored))
            writer.WriteEndObject()
        }).GetProperty("content")
        Assert.Equal(restoredResult.ToolCallId, replay[1].GetProperty("id").GetString())
        Assert.Equal(newId, restoredResult.ToolCallId)
        Assert.Equal(signed, replay[0].GetRawText())
        Assert.Equal(expectedCall, replay[1].GetRawText())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func ReducesToolInputWithoutDecodingOpaqueBlockMembers(opaqueLast bool) {
        let nativeCall = if opaqueLast { NativeToolMembers + ", " + OpaqueToolMember }
            else { OpaqueToolMember + ", " + NativeToolMembers }
        let arguments = "{\"new\":true}"
        let result = FinishToolInput("{" + nativeCall + "}", arguments)
        Assert.Equal("old id", Assert.Single(result.RunnableTools).Id)
        Assert.Equal(ToolArgumentStatus.Ready, Assert.Single(result.ToolChecks).Status)
        let wire = result.WireResponse.GetProperty("content")[0]
        Assert.Equal(arguments, AnthropicResponse.Property(wire, "input")?.GetRawText())
        Assert.Contains(OpaqueToolMember, wire.GetRawText())
        Assert.Contains("\"\\u0069d\" : \"old id\"", wire.GetRawText())
        let replay = result.Completion.Choices[0].Message.ReasoningBlocks!!.OrderedBlocks!![0]
        Assert.Equal(wire.GetRawText(), replay.GetRawText())
    }

    @Theory
    @InlineData(62)
    @InlineData(64)
    public func WrapsDeepAcceptedToolArgumentsWithoutReducingTheirDepth(depth int32) {
        let arguments = "{\"nested\":" + String('[', depth - 1) + "0" + String(']', depth - 1) + "}"
        let result = FinishToolInput("{\"type\":\"tool_use\",\"id\":\"t\",\"name\":\"read\",\"input\":{}}", arguments)
        Assert.Empty(result.ToolFailures)
        Assert.Equal(ToolArgumentStatus.Ready, Assert.Single(result.ToolChecks).Status)
        Assert.Equal(arguments, Assert.IsType[FunctionInput](Assert.Single(result.RunnableTools).Input).Arguments)
        Assert.Equal(arguments, result.WireResponse.GetProperty("content")[0].GetProperty("input").GetRawText())
    }

    @Fact
    public func JoinsTextSurrogatesAcrossDeltas() {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}")
        let high = Event(reducer, "content_block_delta", "{\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"\\uD83D\"}}")
        Assert.Null(Assert.Single(high).Content)
        let low = Event(reducer, "content_block_delta", "{\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"\\uDE00\"}}")
        Assert.Equal("😀", Assert.Single(low).Content)
        let _ = Event(reducer, "content_block_stop", "{\"index\":0}")
        let _ = Event(reducer, "message_stop", "{}")
        Assert.Equal("😀", Assert.IsType[TextContent](reducer.Finish().Completion.Choices[0].Message.Content).Value)
    }

    @Theory
    @InlineData("text")
    @InlineData("thinking")
    public func JoinsSurrogatesWithinInterleavedBlocks(kind string) {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let block = ",\"content_block\":{\"type\":\"" + kind + "\",\"" + kind + "\":\"\"}}"
        let delta = ",\"delta\":{\"type\":\"" + kind + "_delta\",\"" + kind + "\":\""
        let output = (chunk StreamingChunk) -> if kind == "text" { chunk.Content } else { chunk.ReasoningContent }
        let _ = Event(reducer, "content_block_start", "{\"index\":0" + block)
        let high = Assert.Single(Event(reducer, "content_block_delta", "{\"index\":0" + delta + "\\uD83D\"}}"))
        Assert.Null(output(high))
        let _ = Event(reducer, "content_block_start", "{\"index\":1" + block)
        let next = Assert.Single(Event(reducer, "content_block_delta", "{\"index\":1" + delta + "x\\uD83D\"}}"))
        Assert.Equal("x", output(next))
        let repair = Assert.Single(Event(reducer, "content_block_stop", "{\"index\":1}"))
        Assert.Equal("\uFFFD", output(repair))
        Assert.False(repair.TokenEvent)
        let low = Assert.Single(Event(reducer, "content_block_delta", "{\"index\":0" + delta + "\\uDE00\"}}"))
        Assert.Equal("😀", output(low))
        Assert.Empty(Event(reducer, "content_block_stop", "{\"index\":0}"))
        Assert.Empty(Event(reducer, "message_stop", "{}"))
    }

    @Fact
    public func JoinsTextSurrogateAcrossBlockStartAndDelta() {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let initial = Assert.Single(Event(reducer, "content_block_start",
            "{\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"A\\uD83D\"}}"))
        Assert.Equal("A", initial.Content)
        let delta = Assert.Single(Event(reducer, "content_block_delta",
            "{\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"\\uDE00B\"}}"))
        Assert.Equal("😀B", delta.Content)
        Assert.Empty(Event(reducer, "content_block_stop", "{\"index\":0}"))
        Assert.Empty(Event(reducer, "message_stop", "{}"))
        let result = reducer.Finish()
        Assert.Equal("A😀B", Assert.IsType[TextContent](result.Completion.Choices[0].Message.Content).Value)
        Assert.Equal("A😀B", result.WireResponse.GetProperty("content")[0].GetProperty("text").GetString())
    }

    @Theory
    @InlineData("tool_use")
    @InlineData("server_tool_use")
    public func JoinsToolInputSurrogatesAcrossDeltas(kind string) {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":{\"type\":\"" + kind +
            "\",\"id\":\"t\",\"name\":\"read\",\"input\":{}}}")
        let high = Event(reducer, "content_block_delta",
            "{\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\\\"\\uD83D\"}}")
        let low = Event(reducer, "content_block_delta",
            "{\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\uDE00\\\"}\"}}")
        let _ = Event(reducer, "content_block_stop", "{\"index\":0}")
        let _ = Event(reducer, "message_stop", "{}")
        let result = reducer.Finish()
        Assert.Empty(result.ToolFailures)
        Assert.Null(result.Completion.Choices[0].Message.Content)
        Assert.Equal("😀", result.WireResponse.GetProperty("content")[0].GetProperty("input").GetProperty("path").GetString())
        if kind == "tool_use" {
            let prefix = Assert.Single(Assert.Single(high).ToolCallDeltas).InputDelta
            let rest = Assert.Single(Assert.Single(low).ToolCallDeltas).InputDelta
            Assert.Equal("{\"path\":\"😀\"}", prefix + rest)
            let input = Assert.IsType[FunctionInput](Assert.Single(result.RunnableTools).Input)
            Assert.Equal("😀", JsonElement.Parse(input.Arguments).GetProperty("path").GetString())
        } else {
            Assert.Empty(high)
            Assert.Empty(low)
            Assert.Empty(result.RunnableTools)
        }
    }

    @Fact
    public func ProgressIsSeparatedFromVisibleTextWhenEnabled() {
        let (chunks, _) = Read("thinking-tool", ProgressPolicy())
        Assert.Equal("Check it.", chunks[1].Content)
        Assert.Null(chunks[1].ReasoningContent)
        Assert.Equal("\n\nNext", chunks[5].Content)
    }

    @Theory
    @InlineData("{\"path\":\"test\",", true, "max_tokens", false, false)
    @InlineData("{\"path\":\"test\",", true, "max_tokens", true, true)
    @InlineData("{\"path\":\"test\",", true, "end_turn", false, true)
    @InlineData("{\"path\":\"test\"}", false, "max_tokens", false, false)
    @InlineData("{\"path\":\"test\"", false, "max_tokens", true, false)
    @InlineData("{\"path\":\"test\",", true, "model_context_window_exceeded", false, false)
    @InlineData("{\"path\":\"test\"", false, "model_context_window_exceeded", true, false)
    @InlineData("x", true, "end_turn", false, false)
    @InlineData("x", true, "max_tokens", false, false)
    public func OnlyRunnableCallsCanReachTheExecutor(raw string, closeBlock bool, stop string, laterText bool, runnable bool) {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"t\",\"name\":\"read\",\"input\":{}}}")
        let buffer = Render(writer -> {
            writer.WriteStartObject()
            writer.WriteNumber("index", 0)
            writer.WriteStartObject("delta")
            writer.WriteString("type", "input_json_delta")
            writer.WriteString("partial_json", raw)
            writer.WriteEndObject()
            writer.WriteEndObject()
        })
        let _ = Event(reducer, "content_block_delta", buffer.GetRawText())
        if closeBlock { let _ = Event(reducer, "content_block_stop", "{\"index\":0}") }
        if laterText {
            let _ = Event(reducer, "content_block_start", "{\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"later\"}}")
            let _ = Event(reducer, "content_block_stop", "{\"index\":1}")
        }
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"" + stop + "\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        let result = reducer.Finish()
        Assert.Equal(if stop == "end_turn" { "stop" } else { "length" }, result.Completion.Choices[0].FinishReason)
        if runnable {
            Assert.Equal("{\"path\":\"test\"}", Assert.IsType[FunctionInput](Assert.Single(result.RunnableTools).Input).Arguments)
            Assert.Empty(result.ToolFailures)
            Assert.Equal(!laterText, result.WireResponse.TryGetProperty("galaxy_salvaged_tool_input_ids", out let _))
            if laterText {
                let ordered = result.Completion.Choices[0].Message.ReasoningBlocks!!.OrderedBlocks!!
                Assert.Equal("tool_use", ordered[0].GetProperty("type").GetString())
                Assert.Equal("later", ordered[1].GetProperty("text").GetString())
            }
        } else {
            Assert.Empty(result.RunnableTools)
            let failure = Assert.IsType[TextContent](Assert.Single(result.ToolFailures).Content).Value
            if raw == "x" {
                let error = "'x' is an invalid start of a value. LineNumber: 0 | BytePositionInLine: 0."
                let expected = "Unable to parse tool parameter JSON from model. Please retry your request or adjust your prompt. Error: " +
                    error + ". JSON: x"
                Assert.Equal(expected, InterfaceStrings.Format("SX-013", []StringSlot{StringSlot("parse error", error), StringSlot("raw json", raw)}))
                Assert.Equal(expected, failure)
                Assert.False(result.WireResponse.TryGetProperty("galaxy_salvaged_tool_input_ids", out _))
            } else {
                Assert.Contains("**The tool call did not run, and nothing changed.**", failure)
                Assert.Equal("t", result.WireResponse.GetProperty("galaxy_salvaged_tool_input_ids")[0].GetString())
                Assert.Equal("test", result.WireResponse.GetProperty("content")[0].GetProperty("input").GetProperty("path").GetString())
                Assert.Equal("{}", Assert.IsType[FunctionInput](result.Completion.Choices[0].Message.ToolCalls!![0].Input).Arguments)
            }
        }
    }

    @Fact
    public func RejectsOutOfOrderBlockStarts() {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"later\"}}")
        let error = Assert.Throws[JsonException](() -> {
            let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"first\"}}")
        })
        Assert.Contains("ascending index", error.Message)
    }

    @Theory
    @InlineData("{}", "[1]")
    @InlineData("{\"input_transformations\":[]}", "[]")
    @InlineData("{\"input_transformations\":[2]}", "[2]")
    public func ReplacesTransformationsOnlyWhenPresent(delta string, expected string) {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Event(reducer, "message_start", "{\"message\":{},\"input_transformations\":[1]}")
        let _ = Event(reducer, "message_delta", "{\"delta\":" + delta + "}")
        let _ = Event(reducer, "message_stop", "{}")
        Assert.Equal(expected, reducer.Finish().WireResponse.GetProperty("input_transformations").GetRawText())
    }

    @Theory
    @InlineData("content_block_stop", false, "before message_start")
    @InlineData("message_start", true, "second message_start")
    @InlineData(nil, true, "missing message_stop")
    public func RejectsSequenceViolations(name string?, started bool, diagnostic string) {
        let reducer = AnthropicStreamReducer("stream")
        if started { let _ = Start(reducer) }
        let error = Assert.Throws[JsonException](func() {
            if name == nil { let _ = reducer.Finish() }
            else { let _ = Event(reducer, name, "{}") }
        })
        Assert.Contains(diagnostic, error.Message)
    }

    @Theory
    @InlineData("\"id\":\"t\",")
    @InlineData("\"id\":\"\",")
    @InlineData("")
    public func MaxTokensWithoutMessageStopDoesNotComplete(idField string) {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":{\"type\":\"tool_use\"," +
            idField + "\"name\":\"read\",\"input\":{\"path\":\"test\"}}}")
        let _ = Event(reducer, "content_block_stop", "{\"index\":0}")
        Assert.Empty(Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"max_tokens\"}}"))
        let error = Assert.Throws[JsonException](func() { let _ = reducer.Finish() })
        Assert.Contains("missing message_stop", error.Message)
    }

    @Theory
    @InlineData("{\"path\":\"test\"}", "tool_use")
    @InlineData(nil, "max_tokens")
    public func ToolWithIdButNoNameIsRepairable(arguments string?, stop string) {
        let result = FinishToolInput("{\"type\":\"tool_use\",\"id\":\"t\"}", arguments, stop)
        let call = Assert.Single(result.Completion.Choices[0].Message.ToolCalls!!)
        Assert.Equal("t", call.Id)
        Assert.Equal("invalid_tool_call", call.Input.Name)
        Assert.Empty(result.RunnableTools)
        let failure = Assert.Single(result.ToolFailures)
        Assert.Equal("t", failure.ToolCallId)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S18_020, []StringSlot{StringSlot("raw arguments", arguments ?? "")}),
            Assert.IsType[TextContent](failure.Content).Value)
        Assert.Equal(call.PrecomputedFailure, Assert.IsType[TextContent](failure.Content).Value)
        Assert.Equal("invalid_tool_call",
            Assert.Single(result.Completion.Choices[0].Message.ReasoningBlocks!!.OrderedBlocks!!).GetProperty("name").GetString())
    }

    @Theory
    @InlineData("max_tokens", "length")
    @InlineData("model_context_window_exceeded", "length")
    @InlineData("tool_use", "tool_calls")
    @InlineData("refusal", "content_filter")
    @InlineData("end_turn", "stop")
    @InlineData("stop_sequence", "stop")
    @InlineData("pause_turn", "stop")
    @InlineData("compaction", "stop")
    @InlineData(nil, "stop")
    @InlineData("unknown", "stop")
    public func MapsStopReasons(reason string?, expected string) {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        if reason != nil { let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"" + reason + "\"}}") }
        let _ = Event(reducer, "message_stop", "{}")
        Assert.Equal(expected, reducer.Finish().Completion.Choices[0].FinishReason)
    }

    @Theory
    @InlineData("{\"input_tokens\":0}", "0", false)
    @InlineData("{\"input_tokens\":5,\"cache_read_input_tokens\":2}", "7", false)
    @InlineData("{\"cache_read_input_tokens\":2,\"cache_creation_input_tokens\":3}", nil, true)
    @InlineData("{\"input_tokens\":5,\"cache_creation_input_tokens\":0}", "5", false)
    public func KeepsMissingInputDistinctFromZero(raw string, prompt string?, hasTtl bool) {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Event(reducer, "message_start", "{\"message\":{\"usage\":" + raw + "}}")
        let _ = Event(reducer, "message_stop", "{}")
        let usage = reducer.Finish().Completion.Usage.Value
        Assert.Equal(prompt, AnthropicResponse.Property(usage, "prompt_tokens")?.GetRawText())
        let details = AnthropicResponse.Property(usage, "prompt_tokens_details")
        Assert.Equal(hasTtl, details != nil && details.Value.TryGetProperty("cache_creation_ttl", out let _))
    }

    @Theory
    @InlineData("{\"cache_creation_input_tokens\":3,\"cache_creation\":{\"ephemeral_5m_input_tokens\":3,\"ephemeral_1h_input_tokens\":0}}", "5m", "3")
    @InlineData("{\"cache_creation_input_tokens\":3,\"cache_creation\":{\"ephemeral_5m_input_tokens\":0,\"ephemeral_1h_input_tokens\":3}}", "1h", "3")
    @InlineData("{\"cache_creation_input_tokens\":3,\"cache_creation\":{\"ephemeral_5m_input_tokens\":1,\"ephemeral_1h_input_tokens\":2}}", "mixed", "3")
    @InlineData("{\"cache_creation_input_tokens\":3}", "5m", "3")
    @InlineData("{\"cache_creation_input_tokens\":3,\"cache_creation\":{}}", nil, "3")
    @InlineData("{\"cache_creation_input_tokens\":0,\"cache_creation\":{\"ephemeral_5m_input_tokens\":0,\"ephemeral_1h_input_tokens\":0}}", nil, "0")
    @InlineData("{\"cache_creation\":{\"ephemeral_1h_input_tokens\":3}}", "1h", nil)
    @InlineData("{}", nil, nil)
    public func NormalizesCacheCreationLifetime(raw string, ttl string?, total string?) {
        let message = "{\"usage\":" + raw + "}"
        let (usage, reported) = AnthropicResponse.NormalizeUsage(JsonElement.Parse(message))
        AssertCacheCreationLifetime(usage, reported, ttl, total)

        for finalDelta in []bool{false, true} {
            let reducer = AnthropicStreamReducer("stream")
            let _ = Event(reducer, "message_start", "{\"message\":" + (if finalDelta { "{}" } else { message }) + "}")
            let _ = Event(reducer, "message_delta", if finalDelta {
                "{\"delta\":{},\"usage\":" + raw + "}"
            } else { "{\"delta\":{},\"usage\":{\"output_tokens\":1}}" })
            let _ = Event(reducer, "message_stop", "{}")
            let completion = reducer.Finish().Completion
            AssertCacheCreationLifetime(completion.Usage, completion.ProviderReportedUsage, ttl, total)
        }
    }

    private func AssertCacheCreationLifetime(usage JsonElement?, reported ProviderReportedUsage, ttl string?, total string?) {
        let details = if let value = usage { AnthropicResponse.Property(value, "prompt_tokens_details") } else { nil }
        Assert.Equal(ttl, if let value = details { AnthropicResponse.StringValue(value, "cache_creation_ttl") } else { nil })
        Assert.Equal(total, if let value = details { AnthropicResponse.Property(value, "cache_creation_tokens")?.GetRawText() } else { nil })
        if let value = usage { Assert.False(value.TryGetProperty("completion_tokens_details", out let _)) }
        let rawReported = Render(writer -> reported.Write(writer))
        Assert.Equal(total, AnthropicResponse.Property(rawReported, "cacheWriteTokens")?.GetRawText())
        Assert.All(rawReported.EnumerateObject(), property -> {
            Assert.True(property.Name is ("cacheWriteTokens" or "outputTokens"), property.Name)
        })
    }

    private func ProgressPolicy(updates bool = true) AnthropicThinkingPolicy {
        let flags = FeatureFlagSnapshot(ImmutableDictionary[string, bool].Empty.Add("THINKING_DISPLAY_UPDATES", updates))
        return AnthropicThinkingPolicy.Resolve("claude-opus-5-5", JsonElement(), ModelUpdateEncoding.Anthropic, flags)
    }

    private func Read(file string, policy AnthropicThinkingPolicy? = nil) (IReadOnlyList[StreamingChunk], AnthropicStreamResult) {
        let bytes = File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", file + ".sse"))
        using let parser = SseParser()
        let reducer = AnthropicStreamReducer("stream", policy)
        let chunks = List[StreamingChunk]()
        for var offset = 0; offset < bytes.Length; offset += 19 {
            for frame in parser.Push(bytes.AsSpan(offset, Math.Min(19, bytes.Length - offset))) {
                chunks.AddRange(reducer.Push(frame))
            }
        }
        return (chunks.AsReadOnly(), reducer.Finish())
    }

    private func FinishToolInput(block string, arguments string?, stop string = "tool_use") AnthropicStreamResult {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":" + block + "}")
        if arguments != nil {
            let delta = JsonEncodedText.Encode(arguments).ToString()
            let _ = Event(reducer, "content_block_delta",
                "{\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"" + delta + "\"}}")
        }
        let _ = Event(reducer, "content_block_stop", "{\"index\":0}")
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"$stop\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        return reducer.Finish()
    }

    private func Start(reducer AnthropicStreamReducer) IReadOnlyList[StreamingChunk] ->
        Event(reducer, "message_start", "{\"message\":{\"id\":\"m\",\"model\":\"claude-test\"}}")

    private func Event(reducer AnthropicStreamReducer, name string, data string) IReadOnlyList[StreamingChunk] ->
        reducer.Push(SseEvent(SseEventKind.Data, name, data))

    private func Render(write Action[Utf8JsonWriter]) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        write(writer)
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan)
    }
}
