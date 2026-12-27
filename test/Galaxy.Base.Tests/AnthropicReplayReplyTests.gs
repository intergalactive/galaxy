package Galaxy.Base.Tests

import Galaxy.Base.Ids
import Galaxy.Base.Network
import Galaxy.Base.Replay
import Galaxy.Runtime.Core.Providers
import Galaxy.Runtime.Replay
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text
import System.Text.Json
import System.Text.Json.Nodes
import Xunit

public class AnthropicReplayReplyTests {
    @Fact
    public func MatchesTheGoldenStreamAndErrorResponse() {
        let recording = Fixture()
        let renderer = FixedRenderer()
        let context = Context()
        Assert.Empty(context.Mappings.Normalization.ToolCallIds)
        let reply = renderer.Render(recording.Conversations[0].Messages[1], context)
        Assert.Equal(200, reply.Status)
        Assert.Equal("text/event-stream", Assert.Single(reply.Headers["content-type"]))
        let golden = File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", "replay-reply.sse"))
        Assert.Equal(golden, reply.Body)

        let error = renderer.RenderError(recording.Conversations[1].Error!!, context.Mappings)
        Assert.Equal(429, error.Status)
        Assert.Equal("application/json", Assert.Single(error.Headers["content-type"]))
        Assert.Equal("0.5", Assert.Single(error.Headers["retry-after"]))
        let body = Encoding.UTF8.GetString(error.Body)
        Assert.Equal("{\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\",\"message\":\"Try again in /live/work.\"}}",
            body)
        let parsed = WireError(error.Status, error.Headers, body)
        Assert.Equal("rate_limit_error", parsed.Type)
        Assert.Equal("Try again in /live/work.", parsed.StructuredMessage)
        Assert.Null(ReplayReplyRenderers.Find("chat"))
        Assert.IsType[AnthropicReplyRenderer](ReplayReplyRenderers.Find("anthropic"))
    }

    @Fact
    public func AgentAliasesAreResolvedBeforeExpandingOtherArgumentValues() {
        let alias = "inspect " + ReplayPlaceholders.Workdir
        let task = HistoryCall("prior", "task", "{\"name\":\"$alias\"}")
        let context = Context("{\"messages\":[" + task +
            ",{\"role\":\"tool\",\"tool_call_id\":\"prior\",\"content\":\"agent_id: agent_123\"}]}")
        Assert.Equal(alias, context.Mappings.Normalization.AgentIds["agent_123"])
        let unmatched = "unknown " + ReplayPlaceholders.Workdir
        let recorded = Fixture().Conversations[0].Messages[1]
        let call = recorded.ToolCalls[0] with { Name = "write_agent",
            Payload = "{\"agent_id\":\"$alias\",\"agent_ids\":[\"$alias\",\"$unmatched\"],\"nested\":{\"agent_id\":\"$alias\"},\"message\":\"$alias\"}" }
        let reply = recorded with { ToolCalls = recorded.ToolCalls.SetItem(0, call) }
        let message = Assert.Single(Parse(FixedRenderer().Render(reply, context).Body).Completion.Choices).Message
        let args = JsonElement.Parse(Assert.IsType[FunctionInput](message.ToolCalls!![0].Input).Arguments)
        Assert.Equal("agent_123", args.GetProperty("agent_id").GetString())
        Assert.Equal("agent_123", args.GetProperty("agent_ids")[0].GetString())
        Assert.Equal(unmatched, args.GetProperty("agent_ids")[1].GetString())
        Assert.Equal("inspect /live/work", args.GetProperty("nested").GetProperty("agent_id").GetString())
        Assert.Equal("inspect /live/work", args.GetProperty("message").GetString())
    }

    @Fact
    public func SseAndAnthropicParsersRecoverTheReply() {
        let recorded = Fixture().Conversations[0].Messages[1]
        let context = Context()
        let rendered = FixedRenderer().Render(recorded, context)
        let result = Parse(rendered.Body)
        let completion = result.Completion
        let parsed = Assert.Single(completion.Choices)
        Assert.Equal("claude-live", completion.Model)
        Assert.Equal("Ready in /live/work.", Assert.IsType[TextContent](parsed.Message.Content).Value)
        Assert.Equal(recorded.Reasoning, parsed.Message.ReasoningText)
        Assert.Equal("length", parsed.FinishReason)
        Assert.False(result.WireResponse.GetProperty("content")[0].TryGetProperty("signature", out _))
        let calls = parsed.Message.ToolCalls!!
        Assert.Equal(recorded.ToolCalls.Length, calls.Count)
        Assert.Equal("toolu_1", calls[0].Id)
        Assert.Equal("powershell", calls[0].Input.Name)
        Assert.Equal("/live/work/run", JsonElement.Parse(Assert.IsType[FunctionInput](calls[0].Input).Arguments).GetProperty("path").GetString())
        Assert.Equal("toolu_2", calls[1].Id)
        Assert.Equal("read_powershell", calls[1].Input.Name)
        Assert.Equal(recorded.ToolCalls[1].Payload, Assert.IsType[FunctionInput](calls[1].Input).Arguments)
        let usage = recorded.Usage!!
        let reported = completion.ProviderReportedUsage
        let normalized = completion.Usage!!
        Assert.Equal(usage.InputTokens, normalized.GetProperty("prompt_tokens").GetInt64())
        Assert.Equal(usage.OutputTokens, reported.OutputTokens)
        Assert.Equal(usage.CacheReadTokens, reported.CacheReadTokens)
        Assert.Equal(usage.CacheWriteTokens, reported.CacheWriteTokens)
        Assert.Equal(usage.ReasoningTokens, reported.ReasoningTokens)
        Assert.Equal(usage.CostUsd, normalized.GetProperty("cost").GetDouble())
    }

    @Theory
    @InlineData("file")
    @InlineData("image")
    @InlineData("image_url")
    @InlineData("tool_reference")
    public func FunctionArgumentsExpandPathsRegardlessOfObjectType(kind string) {
        let recorded = Fixture().Conversations[0].Messages[1]
        let call = recorded.ToolCalls[0] with {
            Payload = "{\"type\":\"$kind\",\"path\":\"" + ReplayPlaceholders.Workdir + "/sample.txt\"}"
        }
        let reply = recorded with { ToolCalls = recorded.ToolCalls.SetItem(0, call) }
        let result = Parse(FixedRenderer().Render(reply, Context()).Body)
        let actual = Assert.IsType[FunctionInput](Assert.Single(result.Completion.Choices).Message.ToolCalls!![0].Input)
        let input = JsonElement.Parse(actual.Arguments)
        Assert.Equal(kind, input.GetProperty("type").GetString())
        Assert.Equal("/live/work/sample.txt", input.GetProperty("path").GetString())
    }

    @Theory
    @InlineData("read_agent")
    @InlineData("write_agent")
    public func AgentAliasesExpandOnlyInAgentToolIdFields(tool string) {
        let task = HistoryCall("prior", "task", "{\"name\":\"build\"}")
        let context = Context("{\"messages\":[" + task +
            ",{\"role\":\"tool\",\"tool_call_id\":\"prior\",\"content\":\"agent_id: agent_123\"}]}")
        Assert.Equal("build", context.Mappings.Normalization.AgentIds["agent_123"])
        let recorded = Fixture().Conversations[0].Messages[1]
        let payload = "{\"agent_id\":\"build\",\"agent_ids\":[\"build\",\"unknown\"],\"nested\":{\"agent_id\":\"build\"},\"message\":\"The build passed.\"}"
        let call = recorded.ToolCalls[0] with { Name = tool, Payload = payload }
        let ordinary = recorded.ToolCalls[1] with { Name = "inspect", Payload = payload }
        let reply = recorded with { Content = "The build passed.", Reasoning = "Check the build.", ToolCalls =
            recorded.ToolCalls.SetItem(0, call).SetItem(1, ordinary) }
        let message = Assert.Single(Parse(FixedRenderer().Render(reply, context).Body).Completion.Choices).Message
        Assert.Equal(reply.Content, Assert.IsType[TextContent](message.Content).Value)
        Assert.Equal(reply.Reasoning, message.ReasoningText)
        let calls = message.ToolCalls!!
        let args = JsonElement.Parse(Assert.IsType[FunctionInput](calls[0].Input).Arguments)
        Assert.Equal("agent_123", args.GetProperty("agent_id").GetString())
        Assert.Equal("agent_123", args.GetProperty("agent_ids")[0].GetString())
        Assert.Equal("unknown", args.GetProperty("agent_ids")[1].GetString())
        Assert.Equal("build", args.GetProperty("nested").GetProperty("agent_id").GetString())
        Assert.Equal("The build passed.", args.GetProperty("message").GetString())
        Assert.Equal(payload, Assert.IsType[FunctionInput](calls[1].Input).Arguments)
    }

    @Theory
    @InlineData(0.00001, "0.00001")
    @InlineData(1e20, "100000000000000000000")
    public func TinyAndLargeRetryDelaysUseDecimalSeconds(seconds float64, expected string) {
        let error = Fixture().Conversations[1].Error!! with { RetryAfter = seconds }
        let reply = FixedRenderer().RenderError(error, Context().Mappings)
        let value = Assert.Single(reply.Headers["retry-after"])
        Assert.Equal(expected, value)
        let delay = RetryDelay.ReadRetryAfterSeconds(value, TimeProvider.System)
        Assert.Equal(seconds, delay)
    }

    @Theory
    @InlineData("-0.0", int64.MinValue)
    @InlineData("0.0", 0L)
    public func BothSignsOfZeroProduceAParseableRetryDelay(recorded string, bits int64) {
        let recording = RecordingReader.Parse(Encoding.UTF8.GetBytes(
            "format: 1\nruntimeVersion: test\nconversations:\n  - messages: [{role: user}]\n" +
            "    error: {status: 503, message: retry, retryAfter: $recorded}\n"))
        let error = recording.Conversations[0].Error!!
        Assert.Equal(bits, BitConverter.DoubleToInt64Bits(error.RetryAfter!!))
        let reply = FixedRenderer().RenderError(error, Context().Mappings)
        let value = Assert.Single(reply.Headers["retry-after"])
        Assert.Equal("0", value)
        Assert.Equal(0.0, RetryDelay.ReadRetryAfterSeconds(value, TimeProvider.System))
    }

    @Fact
    public func SplitsTextAndThinkingWithoutCuttingTheSurrogatePair() {
        let recorded = Fixture().Conversations[0].Messages[1]
        let beforePair = System.String('a', 63)
        let afterBoundary = "🚀" + System.String('b', 62)
        let text = beforePair + afterBoundary
        let arguments = "{\"id\":\"" + System.String('x', 90) + "\"}"
        let call = recorded.ToolCalls[1] with { Payload = arguments }
        let reply = recorded with { Content = text, Reasoning = text, ToolCalls = recorded.ToolCalls.SetItem(1, call) }
        let rendered = FixedRenderer().Render(reply, Context())
        using let sse = SseParser()
        let frames = sse.Push(rendered.Body)
        let thinking = List[string]()
        let content = List[string]()
        let input = List[string]()
        for frame in frames {
            if frame.Name != "content_block_delta" { continue }
            let data = JsonElement.Parse(frame.Data)
            let delta = data.GetProperty("delta")
            switch delta.GetProperty("type").GetString() {
                case "thinking_delta": { thinking.Add(delta.GetProperty("thinking").GetString()!!) }
                case "text_delta": { content.Add(delta.GetProperty("text").GetString()!!) }
                case "input_json_delta" when data.GetProperty("index").GetInt32() == 3: {
                    input.Add(delta.GetProperty("partial_json").GetString()!!)
                }
            }
        }
        Assert.Equal([]string{beforePair, afterBoundary}, thinking.ToArray())
        Assert.Equal([]string{beforePair, afterBoundary}, content.ToArray())
        Assert.Equal(arguments, Assert.Single(input))
        let parsed = Assert.Single(Parse(rendered.Body).Completion.Choices)
        Assert.Equal(text, Assert.IsType[TextContent](parsed.Message.Content).Value)
        Assert.Equal(text, parsed.Message.ReasoningText)
    }

    @Theory
    @InlineData(0, "toolu_1")
    @InlineData(1, "functions.read_powershell:1")
    @InlineData(2, "read_powershell:1")
    public func BufferedRepliesUseTheSameCallIdsButFreshMessageIds(style int32, id string) {
        let prior = HistoryCall("toolu_prior", "powershell", "{}")
        let context = Context("{\"messages\":[" + prior +
            ",{\"role\":\"tool\",\"tool_call_id\":\"toolu_prior\",\"content\":\"ok\"},{\"role\":\"user\",\"content\":\"Continue\"}]}"
            ) with { IdStyle = ToolCallIdStyle(style) }
        let recording = Fixture().Conversations[0].Messages[1]
        let renderer = FixedRenderer()
        let first = Parse(renderer.Render(recording, context).Body).WireResponse
        let buffered = renderer.Render(recording with { FinishReason = RecordedFinishReason.ToolCalls },
            context with { Stream = false })
        Assert.Equal("application/json", Assert.Single(buffered.Headers["content-type"]))
        let second = JsonElement.Parse(buffered.Body)
        Assert.NotEqual(first.GetProperty("id").GetString(), second.GetProperty("id").GetString())
        Assert.Equal("toolu_prior", first.GetProperty("content")[2].GetProperty("id").GetString())
        Assert.Equal("toolu_prior", second.GetProperty("content")[2].GetProperty("id").GetString())
        Assert.Equal(id, first.GetProperty("content")[3].GetProperty("id").GetString())
        Assert.Equal(id, second.GetProperty("content")[3].GetProperty("id").GetString())
        Assert.Equal("tool_use", second.GetProperty("stop_reason").GetString())
        Assert.Equal(0.00042, second.GetProperty("usage").GetProperty("cost").GetDouble())
    }

    private func Parse(bytes []byte) AnthropicStreamResult {
        using let parser = SseParser()
        let reducer = AnthropicStreamReducer("replay")
        for var offset = 0; offset < bytes.Length; offset += 17 {
            for frame in parser.Push(bytes.AsSpan(offset, Math.Min(17, bytes.Length - offset))) {
                let _ = reducer.Push(frame)
            }
        }
        Assert.True(reducer.IsStopped)
        return reducer.Finish()
    }

    private func FixedRenderer() AnthropicReplyRenderer {
        var next = 0
        return AnthropicReplyRenderer(() -> {
            next++
            return next.ToString(CultureInfo.InvariantCulture)
        })
    }

    private func Context(request string = "{\"messages\":[{\"role\":\"user\",\"content\":\"\"}]}") ReplayReplyContext {
        let normalization = ReplayRequestNormalizer.NormalizeJson(request,
            ReplayNormalizationOptions(workingDirectory: "/live/work")).Mappings
        return ReplayReplyContext("claude-live", true, ReplayRenderMappings("/live/work", "powershell",
            "read_powershell", normalization), ReplayReplyConversation())
    }

    private func HistoryCall(id string, name string, arguments string) string ->
        "{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"$id\",\"type\":\"function\",\"function\":{\"name\":\"$name\",\"arguments\":" +
        JsonValue.Create(arguments).ToJsonString() + "}}]}"

    private func Fixture() Recording -> RecordingReader.Parse(Encoding.UTF8.GetBytes(
        "format: 1\nruntimeVersion: test\nconversations:\n" +
        "  - messages:\n" +
        "      - role: user\n" +
        "      - role: assistant\n" +
        "        content: 'Ready in " + ReplayPlaceholders.Workdir + ".'\n" +
        "        reasoning: 'Check both tools.'\n" +
        "        toolCalls:\n" +
        "          - {id: toolcall_0, name: '" + ReplayPlaceholders.Shell + "', arguments: '{\"path\":\"" +
            ReplayPlaceholders.Workdir + "/run\"}'}\n" +
        "          - {id: toolcall_1, name: '" + ReplayPlaceholders.ReadShell + "', arguments: '{\"id\":\"abc\"}'}\n" +
        "        finishReason: length\n" +
        "        stamps: {model: claude-recorded}\n" +
        "        usage: {inputTokens: 22, outputTokens: 10, cacheReadTokens: 3, cacheWriteTokens: 2, reasoningTokens: 4, costUsd: 0.00042}\n" +
        "  - messages: [{role: user}]\n" +
        "    error: {status: 429, code: rate_limit_error, message: 'Try again in " + ReplayPlaceholders.Workdir +
            ".', retryAfter: 0.5}\n"))
}
