package Galaxy.SchemaGen.Tests

import Galaxy.Contracts
import Galaxy.Tools.SchemaGen
import System
import System.IO
import System.Text.Json
import Xunit

public class EventLintTests {
    private func Write(fixture SchemaFixture, content string) {
        File.WriteAllText(Path.Combine(fixture.Dir, "session-events.schema.json"),
            "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",$content}")
    }

    @Theory
    @InlineData("session.start", "{}", "SG028")
    @InlineData("assistant.message", "{\"stability\":\"experimental\"}", "SG028")
    @InlineData("extension.future", "{\"stability\":\"stable\"}", "SG028")
    @InlineData("session.run_started", "{\"stability\":\"experimental\"}", "SG027")
    @InlineData("session.usage_record", "{\"visibility\":\"internal\",\"stability\":\"experimental\"}", "SG027")
    @InlineData("private.receipt", "{\"visibility\":\"internal\",\"stability\":null}", "SG027")
    @InlineData("assistant.idle", "{\"stability\":\"stable\",\"required\":[\"ephemeral\"],\"properties\":{\"ephemeral\":{\"const\":true}}}", "SG029")
    public func PayloadMapsCannotBypassEventRules(tag string, payload string, rule string) {
        using let fixture = SchemaFixture()
        Write(fixture, "\"events\":{\"$tag\":$payload}")
        fixture.Reject(rule, tag)
    }

    @Theory
    @InlineData("", "{}")
    @InlineData("", "{\"const\":true}")
    @InlineData("\"required\":[\"ephemeral\"],", "{\"type\":\"boolean\"}")
    @InlineData("\"required\":[\"ephemeral\"],", "{\"const\":false}")
    @InlineData("\"required\":[\"ephemeral\"],", "{\"enum\":[true]}")
    public func PinnedEnvelopeRequiresBothRequiredAndTrueConst(required string, flag string) {
        using let fixture = SchemaFixture()
        Write(fixture, "\"oneOf\":[{\"stability\":\"stable\",${required}\"properties\":{" +
            "\"type\":{\"const\":\"session.idle\"},\"data\":{},\"ephemeral\":$flag}}]")
        fixture.Reject("SG029", "ephemeral")
    }

    @Theory
    @InlineData("assistant.message", "encryptedContent")
    @InlineData("session.error", "url")
    @InlineData("tool.execution_complete", "codeIndex")
    @InlineData("user.message", "codeContext")
    @InlineData("exit_plan_mode.completed", "freshContext")
    @InlineData("session.compaction_start", "nativeCompaction")
    @InlineData("subagent.failed", "worktree")
    public func NarrowingOnlyAppliesWhenAFieldExists(tag string, name string) {
        using let fixture = SchemaFixture()
        let pin = if tag == "exit_plan_mode.completed" { "\"required\":[\"ephemeral\"]," } else { "" }
        let flag = if tag == "exit_plan_mode.completed" { "\"ephemeral\":{\"const\":true}," } else { "" }
        let prefix = "\"oneOf\":[{${pin}\"stability\":\"stable\",\"properties\":{${flag}\"type\":{\"const\":\"$tag\"}," +
            "\"data\":{\"$$ref\":\"#/definitions/Data\"}}}]," +
            "\"definitions\":{\"Data\":{\"allOf\":[{\"properties\":{"
        let suffix = "}}]}}"
        Write(fixture, prefix + suffix)
        Assert.Empty(SchemaLint.Check(fixture.Dir))
        Write(fixture, prefix + "\"$name\":{\"x-stability\":\"stable\"}" + suffix)
        fixture.Reject("SG030", name)
        Write(fixture, prefix + "\"$name\":{\"x-stability\":\"experimental\"}" + suffix)
        Assert.Empty(SchemaLint.Check(fixture.Dir))
    }

    @Fact
    public func NarrowingsApplyToDiscriminatedPermissionAndAttachmentMembers() {
        using let fixture = SchemaFixture()
        Write(fixture, "\"events\":{\"permission.requested\":{\"stability\":\"stable\",\"properties\":{" +
            "\"permissionRequest\":{\"oneOf\":[{\"properties\":{\"kind\":{\"const\":\"shell\"},\"stdinFor\":{}}}]}}}}")
        fixture.Reject("SG030", "shell/stdinFor")
        Write(fixture, "\"events\":{\"user.message\":{\"stability\":\"stable\",\"properties\":{" +
            "\"attachments\":{\"items\":{\"oneOf\":[{\"properties\":{\"type\":{\"const\":\"github_file\"}}}]}}}}}")
        fixture.Reject("SG030", "github_file")
    }

    @Fact
    public func ComposedPinsAndTransportNarrowingsApplyToTheSameEvent() {
        using let fixture = SchemaFixture()
        let schema = "\"definitions\":{\"Pin\":{\"required\":[\"ephemeral\"],\"properties\":{\"ephemeral\":{\"const\":true}}}}," +
            "\"oneOf\":[{\"allOf\":[{\"$$ref\":\"#/definitions/Pin\"}],\"stability\":\"stable\",\"properties\":{" +
            "\"type\":{\"const\":\"assistant.usage\"},\"data\":{\"properties\":{\"websocketFallbackReason\":{}}}}}]"
        Write(fixture, schema)
        fixture.Reject("SG030", "websocketFallbackReason")
        Write(fixture, schema.Replace("\"websocketFallbackReason\":{}", "\"websocketFallbackReason\":{\"x-stability\":\"experimental\"}"))
        Assert.Empty(SchemaLint.Check(fixture.Dir))
    }

    @Fact
    public func InternalBranchesAndMapEntriesAreNotSdkVariants() {
        using let fixture = SchemaFixture()
        Write(fixture, "\"events\":{\"private.map\":{\"visibility\":\"internal\"},\"public.example\":{\"stability\":\"experimental\"}}," +
            "\"definitions\":{\"SessionEvent\":{\"oneOf\":[{\"$$ref\":\"#/definitions/PrivateBranch\"}]}," +
            "\"PrivateBranch\":{\"allOf\":[{\"visibility\":\"internal\"}]," +
            "\"properties\":{\"type\":{\"const\":\"private.branch\"},\"data\":{}}}}")
        let output = Path.Combine(fixture.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(fixture.Dir, output))
        let union = File.ReadAllText(Path.Combine(output, "SessionEvents.g.gs"))
        Assert.Contains("PublicExampleEvent", union, StringComparison.Ordinal)
        Assert.DoesNotContain("PrivateMap", union, StringComparison.Ordinal)
        Assert.DoesNotContain("PrivateBranch", union, StringComparison.Ordinal)
        Assert.DoesNotContain("\"private.", union, StringComparison.Ordinal)
        let policy = File.ReadAllText(Path.Combine(output, "SessionEventPersistence.g.gs"))
        Assert.Contains("\"private.map\"", policy, StringComparison.Ordinal)
        Assert.Contains("\"private.branch\"", policy, StringComparison.Ordinal)
    }

    @Fact
    public func PrivateRootStateIsNotAPublicUserMessageMember() {
        let context = SessionEventsJsonContext.Default
        for property in context.SessionEventEnvelope.Properties {
            Assert.False(property.Name.StartsWith("__galaxy", StringComparison.Ordinal))
        }
        for property in context.UserMessageData.Properties {
            Assert.False(property.Name.StartsWith("__galaxy", StringComparison.Ordinal))
        }
        let json = "{\"type\":\"user.message\",\"data\":{\"content\":\"hello\"}," +
            "\"__galaxyNonObjectiveContinuationCount\":2,\"__galaxyOriginatingMessageId\":\"private\"}"
        let message = Assert.IsType[UserMessageEvent](JsonSerializer.Deserialize(json, context.SessionEvent))
        Assert.Equal("hello", message.Data.Content)
        Assert.DoesNotContain("__galaxy", JsonSerializer.Serialize[SessionEvent](message, context.SessionEvent), StringComparison.Ordinal)
    }
}
