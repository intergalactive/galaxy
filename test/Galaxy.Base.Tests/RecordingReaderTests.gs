package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.Replay
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Testing.Common
import System
import System.IO
import System.Text
import Xunit

public class RecordingReaderTests {
    @Fact
    public func LoadsImmutableRecordingWithDefaultsAndTypedReplies() {
        using let temp = TestTempDirectory("recording-reader")
        let path = temp.ChildPath("sample.galaxy-replay.yaml")
        File.WriteAllText(path, "format: 1\nruntimeVersion: '1.0'\nfutureField: {ignored: [true, null]}\n" +
            "models: [{id: first}, {id: first, provider: local, limits: {contextWindow: 123}}]\n" +
            "conversations:\n" +
            "  - messages:\n" +
            "      - role: user\n" +
            "      - role: assistant\n" +
            "        content: |-\n" +
            "          first line\n" +
            "          second line\n" +
            "        toolCalls: [{id: toolcall_0, name: run, arguments: '{}'}]\n" +
            "        usage: {inputTokens: 7, costUsd: 0.00042}\n" +
            "        stamps: {model: first}\n" +
            "    responseFormat: {z: 5e-1, a: ['0.5', true, null, 9007199254740993]}\n" +
            "  - messages: [{role: user, content: retry}]\n" +
            "    error: {status: 429, message: retry later, retryAfter: 0.5}\n")
        let (configuration, error, _) = LaunchArguments.Parse([]string{
            "--data-dir", WrapperArgumentTests.PrivateDataDirectory(temp), "--offline", "--replay", path
        })
        Assert.Null(error)
        let launch = configuration!!
        Assert.True(launch.Offline)
        Assert.Equal(ReplayMode.Replay, launch.ReplayMode)
        File.Delete(path)
        let index = launch.ReplayIndex!!
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let stderr = StringWriter()
        let runtime = StandaloneRuntime(process, TimeProvider.System, stderr)
        let id = runtime.HostStartParsed(launch, false)
        Assert.True(id != 0U, stderr.ToString())
        using let engine = process.FindServer(id)!!
        Assert.Same(index, engine.LaunchConfiguration.ReplayIndex)
        let recording = index.Recording
        Assert.Equal("1.0", recording.RuntimeVersion)
        let models = index.ModelsById["first"]
        Assert.Null(models[0].Provider)
        Assert.Null(models[0].Limits)
        Assert.Equal("local", models[1].Provider)
        Assert.Equal(123L, models[1].Limits!!.ContextWindow)
        Assert.Null(models[1].Limits!!.ServedWindow)
        let conversation = recording.Conversations[0]
        Assert.False(conversation.Hold)
        Assert.Null(conversation.Error)
        Assert.Equal("{\"a\":[\"0.5\",true,null,9007199254740993],\"z\":0.5}", conversation.ResponseFormat!!.GetRawText())
        let user = conversation.Messages[0]
        Assert.Equal(RecordedRole.User, user.Role)
        Assert.Empty(user.Content)
        Assert.Empty(user.ToolCalls)
        Assert.Null(user.ToolCallId)
        Assert.Null(user.Reasoning)
        Assert.Equal(RecordedFinishReason.Stop, user.FinishReason)
        Assert.Null(user.Usage)
        Assert.Null(user.Stamps)
        let assistant = conversation.Messages[1]
        Assert.Equal("first line\nsecond line", assistant.Content)
        let call = Assert.Single(assistant.ToolCalls)
        Assert.Equal(RecordedToolCallKind.Function, call.Kind)
        Assert.Equal("{}", call.Payload)
        let usage = assistant.Usage!!
        Assert.Equal(RecordedUsage(7L, 0L, 0L, 0L, 0L, 0.00042), usage)
        Assert.Equal("first", assistant.Stamps!!.Model)
        let failed = recording.Conversations[1]
        Assert.Null(failed.ResponseFormat)
        Assert.Equal(ErrorReply(429, nil, "retry later", 0.5), failed.Error)
    }

    @Fact
    public func OmittedTopLevelArraysAreEmpty() {
        let recording = RecordingReader.Parse(Encoding.UTF8.GetBytes("format: 1\nruntimeVersion: test\n"))
        Assert.Empty(recording.Models)
        Assert.Empty(recording.Conversations)
    }

    @WindowsAtomicFact
    public func LoadsRecordingThroughWindowsSymlink() {
        using let temp = TestTempDirectory("recording-reader")
        let name = "target.galaxy-replay.yaml"
        let link = temp.ChildPath("link.galaxy-replay.yaml")
        File.WriteAllText(temp.ChildPath(name), "format: 1\nruntimeVersion: linked\n")
        WindowsAtomicTestPaths.CreateSymlinkOrSkip(link, name)
        Assert.Equal("linked", RecordingReader.Read(link)!!.Recording.RuntimeVersion)
    }

    @Theory
    @InlineData("user", "null", true, "", ", sourceImageCount: 2")
    @InlineData("user", "{resultIndex: 0}", true, "", ", sourceImageCount: 2")
    @InlineData("user", "{resultIndex: '0', imageIndex: 0}", true, "", ", sourceImageCount: 2")
    @InlineData("user", "{resultIndex: 0, imageIndex: 0.5}", true, "", ", sourceImageCount: 2")
    @InlineData("user", "{resultIndex: 0, imageIndex: -1}", true, "", ", sourceImageCount: 2")
    @InlineData("user", "{resultIndex: 0, imageIndex: 2147483648}", true, "", ", sourceImageCount: 2")
    @InlineData("user", "{resultIndex: 1, imageIndex: 0}", true, "", ", sourceImageCount: 2")
    @InlineData("assistant", "{resultIndex: 0, imageIndex: 0}", true, "", ", sourceImageCount: 2")
    @InlineData("user", "{resultIndex: 0, imageIndex: 0}", false, "", "")
    @InlineData("user", "{resultIndex: 0, imageIndex: 2}", true, "", ", sourceImageCount: 2")
    @InlineData("user", "{resultIndex: 0, imageIndex: 0}", true, "", "")
    @InlineData("user", "{resultIndex: 0, imageIndex: 0}", true, "", ", sourceImageCount: -1")
    @InlineData("user", "{resultIndex: 0, imageIndex: 0}", true, "", ", sourceImageCount: '2'")
    @InlineData("user", "{resultIndex: 0, imageIndex: 0}", true,
        "      - {role: user, relocatedImage: {resultIndex: 0, imageIndex: 0}}\n", ", sourceImageCount: 2")
    @InlineData("user", "{resultIndex: 0, imageIndex: 0}", true, "      - {role: user, content: upload}\n", ", sourceImageCount: 2")
    public func InvalidRelocatedImageOriginsFailLaunch(role string, origin string, includeTool bool, intervening string, count string) {
        using let temp = TestTempDirectory("recording-image-origin")
        let path = temp.ChildPath("invalid.galaxy-replay.yaml")
        let tools = if includeTool {
            "      - {role: assistant, toolCalls: [{id: toolcall_0, name: view, arguments: '{}'}]}\n" +
            "      - {role: tool, toolCallId: toolcall_0, content: result$count}\n"
        } else { "" }
        File.WriteAllText(path, "format: 1\nruntimeVersion: test\nconversations:\n  - messages:\n" +
            tools + intervening + "      - {role: $role, relocatedImage: $origin}\n")
        let (launch, error, _) = LaunchArguments.Parse([]string{
            "--data-dir", WrapperArgumentTests.PrivateDataDirectory(temp), "--replay", path
        })
        Assert.Null(launch)
        Assert.Equal("S01-069", error!!.Id)
    }

    @Theory
    @InlineData(5, 900_000)
    @InlineData(1, 1_100_000)
    public func LoadsRecordingsOverDefaultYamlScalarBudgets(count int32, messageLength int32) {
        using let temp = TestTempDirectory("recording-reader-large")
        let path = temp.ChildPath("large.galaxy-replay.yaml")
        let content = String('x', messageLength)
        let yaml = StringBuilder("format: 1\nruntimeVersion: test\nconversations:\n  - messages:\n")
        for _ in 0 ... count {
            let _ = yaml.Append("      - role: user\n        content: |-\n          ").Append(content).Append('\n')
        }
        File.WriteAllText(path, yaml.ToString())

        let messages = Assert.Single(RecordingReader.Read(path)!!.Recording.Conversations).Messages
        Assert.Equal(count, messages.Length)
        for message in messages {
            Assert.Equal(content, message.Content)
        }
    }

    @Fact
    public func ParsesRecordingsOverDefaultYamlLineAndNodeBudgets() {
        let lines = StringBuilder("format: 1\nruntimeVersion: test\nconversations:\n  - messages:\n" +
            "      - role: assistant\n        content: |-\n")
        for _ in 0 ... 70_000 { let _ = lines.Append("          l\n") }
        let long = Assert.Single(RecordingReader.Parse(Encoding.UTF8.GetBytes(lines.ToString())).Conversations)
        Assert.Equal(70_000 * 2 - 1, Assert.Single(long.Messages).Content.Length)

        let nodes = StringBuilder("format: 1\nruntimeVersion: test\nconversations:\n  - messages:\n")
        for _ in 0 ... 20_000 { let _ = nodes.Append("      - {role: user, content: q}\n") }
        let many = Assert.Single(RecordingReader.Parse(Encoding.UTF8.GetBytes(nodes.ToString())).Conversations)
        Assert.Equal(20_000, many.Messages.Length)
    }

    @Theory
    @InlineData("format: '1'\nruntimeVersion: test\n", "'format' must be a decimal integer")
    @InlineData("format: 1\n", "missing required field 'runtimeVersion'")
    @InlineData("format: 1\nruntimeVersion: test\nruntimeVersion: duplicate\n", "line 3: expected a unique string key")
    @InlineData("format: 1\nruntimeVersion: test\nconversations: [{messages: [], error: {status: 429, message: retry, retryAfter: '0.5'}}]\n",
        "expected a finite number")
    @InlineData("format: 1\nruntimeVersion: test\nconversations: [{messages: [{role: assistant, toolCalls: [{id: c, name: edit, type: custom, input: text}]}]}]\n",
        "missing required field 'arguments'")
    @InlineData("format: 1\nruntimeVersion: test\nconversations: [{messages: [{role: tool, toolInterrupted: 'false'}]}]\n",
        "expected a boolean")
    public func RejectsAmbiguousOrIllTypedData(yaml string, reason string) {
        let bytes = Encoding.UTF8.GetBytes(yaml)
        let error = Assert.Throws[InvalidDataException](() -> { let _ = RecordingReader.Parse(bytes) })
        Assert.Contains(reason, error.Message)
    }

    @Theory
    @InlineData("future:\n  nested:\n    key: first\n    key: second\n", 6)
    @InlineData("future:\n  - key: first\n    'key': second\n", 5)
    @InlineData("future: [{nested: {key: first,\n  \"\\u006bey\": second}}]\n", 4)
    public func RejectsDuplicateDecodedKeysInIgnoredMappings(fields string, duplicateLine int32) {
        let bytes = Encoding.UTF8.GetBytes("format: 1\nruntimeVersion: test\n" + fields)
        let error = Assert.Throws[InvalidDataException](() -> { let _ = RecordingReader.Parse(bytes) })
        Assert.Equal("line $duplicateLine: expected a unique string key", error.Message)
    }

    @Fact
    public func AcceptsRepeatedKeysInDistinctMappingsAndCaseVariantsInOneMapping() {
        let bytes = Encoding.UTF8.GetBytes("format: 1\nruntimeVersion: test\n" +
            "future:\n  - {key: first, Key: distinct}\n  - {'key': second}\n" +
            "  - {key: parent, nested: {key: child}}\n")

        Assert.Equal("test", RecordingReader.Parse(bytes).RuntimeVersion)
    }
}
