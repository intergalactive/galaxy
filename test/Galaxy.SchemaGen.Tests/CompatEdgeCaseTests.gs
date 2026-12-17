package Galaxy.SchemaGen.Tests

import Galaxy.Testing.Common
import Galaxy.Tools.SchemaGen
import System
import System.IO
import System.Linq
import System.Text.Json.Nodes
import System.Threading.Tasks
import Xunit

public class CompatEdgeCaseTests {
    @Fact
    public func EnvelopeAllowsFirstTypedMessageAndUsageReceiptWithoutWaivers() {
        using let original = SchemaFixture()
        using let candidate = SchemaFixture()
        let path = Path.Combine(candidate.Dir, "session-events.schema.json")
        let schema = JsonNode.Parse(File.ReadAllText(path))!!.AsObject()
        // Model the first payload-owning changes: a typed attachment union and
        // required members inside optional objects and a durable receipt.
        schema["$$ref"] = JsonValue.Create("#/definitions/SessionEvent")
        schema["definitions"]!!.AsObject()["SessionEvent"] = JsonNode.Parse(
            "{\"$$ref\":\"#/definitions/SessionEventEnvelope\",\"oneOf\":[{\"stability\":\"stable\",\"properties\":{\"type\":{\"const\":\"user.message\"}," +
            "\"data\":{\"type\":\"object\",\"required\":[\"content\"],\"properties\":{\"content\":{\"type\":\"string\"}," +
            "\"agentMode\":{\"type\":\"string\",\"enum\":[\"interactive\",\"plan\",\"autopilot\",\"shell\"]}," +
            "\"attachments\":{\"type\":\"array\",\"items\":{\"oneOf\":[{\"properties\":{\"type\":{\"const\":\"file\"}}}]}}," +
            "\"responsesReasoning\":{\"type\":\"object\",\"required\":[\"model\"],\"properties\":{\"model\":{\"type\":\"string\"}}}," +
            "\"codeContext\":{\"type\":\"object\",\"x-stability\":\"experimental\",\"required\":[\"indexKey\"]," +
            "\"properties\":{\"indexKey\":{\"type\":\"string\"}}}}}}}," +
            "{\"visibility\":\"internal\",\"properties\":{\"type\":{\"const\":\"session.usage_record\"}," +
            "\"data\":{\"type\":\"object\",\"required\":[\"usage\"],\"properties\":{\"usage\":{\"type\":\"object\"," +
            "\"required\":[\"model\"],\"properties\":{\"model\":{\"type\":\"string\"}}}}}}}]}")
        File.WriteAllText(path, schema.ToJsonString())
        Assert.Empty(SchemaLint.Check(candidate.Dir))
        let report = SchemaCompat.CheckDirectories(original.Dir, candidate.Dir, Array.Empty[string]())
        Assert.Empty(report.Errors)
        Assert.Empty(report.Findings)
    }

    @Theory
    @InlineData("root", true, false)
    @InlineData("SessionEvent", true, false)
    @InlineData("SessionEvent", true, true)
    @InlineData("SessionEventEnvelope", true, false)
    @InlineData("SessionEventEnvelope", true, true)
    @InlineData("root", false, false)
    @InlineData("map", false, false)
    public func InternalBreaksAreExperimentalButOnlyEphemeralChangesCanBeWaived(container string, ephemeral bool, inlinePayload bool) {
        using let pair = CompatFixturePair()
        let tag = if ephemeral { "model.call_start" } else { "session.usage_record" }
        let pin = if ephemeral { "\"required\":[\"ephemeral\"]," } else { "" }
        let flag = if ephemeral { "\"ephemeral\":{\"const\":true}," } else { "" }
        let payload = JsonNode.Parse("{\"type\":\"object\",\"required\":[\"detail\"],\"properties\":{\"detail\":{\"type\":\"string\"}}}")!!.AsObject()
        let events = JsonNode.Parse(MinimalEvents())!!.AsObject()
        let _ = events.Remove("oneOf")
        let defs = events["definitions"]!!.AsObject()
        if !inlinePayload { defs["Payload"] = payload }
        if container == "map" {
            events["events"] = JsonNode.Parse("{\"$tag\":{\"visibility\":\"internal\",\"$$ref\":\"#/definitions/Payload\"}}")
        } else {
            let union = JsonNode.Parse("[{\"allOf\":[{\"visibility\":\"internal\"}],$pin\"properties\":{" +
                "${flag}\"type\":{\"const\":\"$tag\"},\"data\":{\"$$ref\":\"#/definitions/Payload\"}}}]")!!
            if inlinePayload { union[0]!!["properties"]!!.AsObject()["data"] = payload }
            if container == "root" {
                events["oneOf"] = union
            } else {
                if container == "SessionEvent" { defs[container] = JsonObject() }
                defs[container]!!.AsObject()["oneOf"] = union
            }
        }
        SeedMinimal(pair, MinimalApi(), events.ToJsonString())
        let _ = payload.Remove("required")
        let _ = payload["properties"]!!.AsObject().Remove("detail")
        pair.WriteCand("session-events.schema.json", events)
        let strict = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
        Assert.Empty(strict.Errors)
        Assert.True(strict.HasBlocking)
        let labeled = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
        Assert.Empty(labeled.Errors)
        Assert.NotEmpty(labeled.Findings)
        for finding in labeled.Findings {
            Assert.Equal("experimental", finding.Stability)
            Assert.Equal(ephemeral, finding.Waivable)
            Assert.Equal(ephemeral, finding.Waived)
        }
        Assert.Equal(!ephemeral, labeled.HasBlocking)
    }

    // Issue 1: git dubious-ownership (root-in-Alpine container against host-owned /work).
    @Fact
    public async func CompatCliSucceedsUnderDifferentOwnerEnvironment() Task {
        let cli = typeof(SchemaCompat).Assembly.Location
        let repoRoot = RepoPaths.FindRepoRoot()
        let host = RepoPaths.ResolveDotnetPath()

        let options = ChildProcessOptions(host)
        options.WorkingDirectory = repoRoot
        options.Arguments.AddRange([]string{cli, "compat", "--base", "HEAD", "--candidate", "schema"})
        options.EnvironmentVariables["GIT_TEST_ASSUME_DIFFERENT_OWNER"] = "1"
        options.Timeout = TimeSpan.FromMinutes(2)

        let result = await ChildProcessRunner.RunAsync(options)
        Assert.True(result.ExitCode == 0, "Expected exit code 0 under GIT_TEST_ASSUME_DIFFERENT_OWNER=1, got ${result.ExitCode}:\n${result.StderrUtf8}")
    }

    // Issue 2: Recursive $ref comparisons with distinct ref names must terminate cleanly without stack overflow.
    @Fact
    public func RecursiveRefComparisonWithDifferentNamesTerminatesAndDetectsChanges() {
        using let pair = CompatFixturePair()
        let baseApi =
            "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
            "\"NodeA\":{\"type\":\"object\",\"properties\":{\"val\":{\"type\":\"string\"},\"next\":{\"$$ref\":\"#/definitions/NodeA\"}}}," +
            "\"NodeB\":{\"type\":\"object\",\"properties\":{\"val\":{\"type\":\"string\"},\"next\":{\"$$ref\":\"#/definitions/NodeB\"}}}" +
            "},\"server\":{" +
            "\"tree\":{\"rpcMethod\":\"tree\",\"description\":\"Tree\",\"stability\":\"stable\",\"feature\":\"core\"," +
            "\"result\":{\"$$ref\":\"#/definitions/NodeA\"}}" +
            "},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"

        let candApiSame =
            "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
            "\"NodeA\":{\"type\":\"object\",\"properties\":{\"val\":{\"type\":\"string\"},\"next\":{\"$$ref\":\"#/definitions/NodeA\"}}}," +
            "\"NodeB\":{\"type\":\"object\",\"properties\":{\"val\":{\"type\":\"string\"},\"next\":{\"$$ref\":\"#/definitions/NodeB\"}}}" +
            "},\"server\":{" +
            "\"tree\":{\"rpcMethod\":\"tree\",\"description\":\"Tree\",\"stability\":\"stable\",\"feature\":\"core\"," +
            "\"result\":{\"$$ref\":\"#/definitions/NodeB\"}}" +
            "},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"

        SeedMinimal(pair, baseApi, MinimalEvents())
        pair.WriteCandRaw("api.schema.json", candApiSame)

        let clean = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
        Assert.Empty(clean.Errors)
        Assert.Empty(clean.Findings)

        let candApiBroken = candApiSame.Replace(
            "\"NodeB\":{\"type\":\"object\",\"properties\":{\"val\":{\"type\":\"string\"}",
            "\"NodeB\":{\"type\":\"object\",\"properties\":{\"val\":{\"type\":\"integer\"}"
        )
        pair.WriteCandRaw("api.schema.json", candApiBroken)

        let broken = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
        Assert.Empty(broken.Errors)
        Assert.True(broken.HasBlocking)
        Assert.Contains(broken.Findings, f -> f.Kind == "type-changed")
    }

    // Issue 3: $ref siblings and allOf composition (all 4 review probes).
    @Fact
    public func RefSiblingsAndAllOfCompositionReportBreakingChanges() {
        // Probe 3a: Adding required:["x"] beside unchanged $ref.
        {
            using let pair = CompatFixturePair()
            let baseApi =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"Shared\":{\"type\":\"object\",\"properties\":{\"x\":{\"type\":\"string\"}}}" +
                "},\"server\":{\"op\":{\"rpcMethod\":\"op\",\"description\":\"Op\",\"stability\":\"stable\",\"feature\":\"core\"," +
                "\"params\":{\"$$ref\":\"#/definitions/Shared\"},\"result\":{}}},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
            let candApi =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"Shared\":{\"type\":\"object\",\"properties\":{\"x\":{\"type\":\"string\"}}}" +
                "},\"server\":{\"op\":{\"rpcMethod\":\"op\",\"description\":\"Op\",\"stability\":\"stable\",\"feature\":\"core\"," +
                "\"params\":{\"$$ref\":\"#/definitions/Shared\",\"required\":[\"x\"]},\"result\":{}}},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
            SeedMinimal(pair, baseApi, MinimalEvents())
            pair.WriteCandRaw("api.schema.json", candApi)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
            Assert.True(report.HasBlocking)
            Assert.Equal("field-made-required", Assert.Single(report.Findings).Kind)
        }

        // Probe 3b: Making referenced optional property required via allOf.
        {
            using let pair = CompatFixturePair()
            let baseApi =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"Shared\":{\"type\":\"object\",\"properties\":{\"opt\":{\"type\":\"string\"}}}" +
                "},\"server\":{\"op\":{\"rpcMethod\":\"op\",\"description\":\"Op\",\"stability\":\"stable\",\"feature\":\"core\"," +
                "\"params\":{\"allOf\":[{\"$$ref\":\"#/definitions/Shared\"}]},\"result\":{}}},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
            let candApi =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"Shared\":{\"type\":\"object\",\"properties\":{\"opt\":{\"type\":\"string\"}}}" +
                "},\"server\":{\"op\":{\"rpcMethod\":\"op\",\"description\":\"Op\",\"stability\":\"stable\",\"feature\":\"core\"," +
                "\"params\":{\"allOf\":[{\"$$ref\":\"#/definitions/Shared\"},{\"required\":[\"opt\"]}]},\"result\":{}}},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
            SeedMinimal(pair, baseApi, MinimalEvents())
            pair.WriteCandRaw("api.schema.json", candApi)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
            Assert.True(report.HasBlocking)
            Assert.Equal("field-made-required", Assert.Single(report.Findings).Kind)
        }

        // Probe 3c: Removing persisted required status from outer allOf.
        {
            using let pair = CompatFixturePair()
            let baseEvents =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"SessionEventEnvelope\":{\"type\":\"object\",\"required\":[\"id\",\"timestamp\",\"parentId\",\"type\",\"data\"]," +
                "\"properties\":{\"id\":{\"type\":\"string\"},\"timestamp\":{\"type\":\"string\"},\"parentId\":{\"type\":[\"string\",\"null\"]},\"type\":{\"type\":\"string\"},\"data\":{}}}," +
                "\"MsgBase\":{\"type\":\"object\",\"properties\":{\"text\":{\"type\":\"string\"}}}" +
                "},\"oneOf\":[{\"stability\":\"stable\",\"properties\":{\"type\":{\"const\":\"user.message\"}," +
                "\"data\":{\"allOf\":[{\"$$ref\":\"#/definitions/MsgBase\"},{\"required\":[\"text\"]}]}}}]}"
            let candEvents = baseEvents.Replace(",{\"required\":[\"text\"]}", "")
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(report.HasBlocking)
            let f = Assert.Single(report.Findings)
            Assert.Equal("required-persisted-field-removed", f.Kind)
            Assert.False(f.Waived)
        }

        // Probe 3d: Changing scalar allOf constraint string -> integer.
        {
            using let pair = CompatFixturePair()
            let baseApi =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"Scalar\":{\"allOf\":[{\"type\":\"string\"},{\"minLength\":1}]}" +
                "},\"server\":{},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
            let candApi =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"Scalar\":{\"allOf\":[{\"type\":\"integer\"}]}" +
                "},\"server\":{},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
            SeedMinimal(pair, baseApi, MinimalEvents())
            pair.WriteCandRaw("api.schema.json", candApi)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
            Assert.True(report.HasBlocking)
            Assert.Equal("type-changed", Assert.Single(report.Findings).Kind)
        }
    }

    // Issue 4: Dual-write requires 1-to-1 distinct, shape-compatible replacement (plus x-replaced-by support).
    @Fact
    public func DualWriteRenameRequiresDistinctShapeCompatibleReplacements() {
        // 4a. Incompatible type replacement (text: string deprecated, count: integer added) -> FAILS.
        {
            using let pair = CompatFixturePair()
            let baseEvents = PersistEventWithData(
                "{\"type\":\"object\",\"required\":[\"text\"],\"properties\":{\"text\":{\"type\":\"string\"}}}"
            )
            let candEvents = PersistEventWithData(
                "{\"type\":\"object\",\"required\":[],\"properties\":{\"text\":{\"type\":\"string\",\"deprecated\":true},\"count\":{\"type\":\"integer\"}}}"
            )
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(report.HasBlocking)
            Assert.Equal("required-persisted-field-removed", Assert.Single(report.Findings).Kind)
        }

        // 4b. Two renames sharing ONE added field -> FAILS.
        {
            using let pair = CompatFixturePair()
            let baseEvents = PersistEventWithData(
                "{\"type\":\"object\",\"required\":[\"a\",\"b\"],\"properties\":{\"a\":{\"type\":\"string\"},\"b\":{\"type\":\"string\"}}}"
            )
            let candEvents = PersistEventWithData(
                "{\"type\":\"object\",\"required\":[],\"properties\":{\"a\":{\"type\":\"string\",\"deprecated\":true},\"b\":{\"type\":\"string\",\"deprecated\":true},\"c\":{\"type\":\"string\"}}}"
            )
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(report.HasBlocking)
            Assert.Equal("required-persisted-field-removed", Assert.Single(report.Findings).Kind)
        }

        // 4c. Two distinct shape-compatible replacements -> PASSES.
        {
            using let pair = CompatFixturePair()
            let baseEvents = PersistEventWithData(
                "{\"type\":\"object\",\"required\":[\"a\",\"b\"],\"properties\":{\"a\":{\"type\":\"string\"},\"b\":{\"type\":\"integer\"}}}"
            )
            let candEvents = PersistEventWithData(
                "{\"type\":\"object\",\"required\":[],\"properties\":{" +
                "\"a\":{\"type\":\"string\",\"deprecated\":true,\"x-replaced-by\":\"a2\"}," +
                "\"b\":{\"type\":\"integer\",\"deprecated\":true,\"x-replaced-by\":\"b2\"}," +
                "\"a2\":{\"type\":\"string\"},\"b2\":{\"type\":\"integer\"}}}"
            )
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
            Assert.Empty(report.Findings)
            Assert.False(report.HasBlocking)
        }
    }

    // Issue 5: Removing deprecated persisted field before 2-month window expires MUST fail even with schema-break-ok.
    @Fact
    public func PersistedFieldRemovalRequiresExpiredTwoMonthDeprecationWindowAndIsNeverWaived() {
        let clock = FixedClock(DateTimeOffset(2026, 12, 17, 0, 0, 0, TimeSpan.Zero))

        // 5a. Deprecated persisted field with NO x-deprecated-since deleted on experimental persistable event -> FAILS with schema-break-ok.
        {
            using let pair = CompatFixturePair()
            let baseEvents = PersistEventWithData(
                "{\"type\":\"object\",\"properties\":{\"oldText\":{\"type\":\"string\",\"deprecated\":true},\"newText\":{\"type\":\"string\"}}}",
                "experimental"
            )
            let candEvents = PersistEventWithData(
                "{\"type\":\"object\",\"properties\":{\"newText\":{\"type\":\"string\"}}}",
                "experimental"
            )
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"}, clock)
            Assert.True(report.HasBlocking)
            let f = Assert.Single(report.Findings)
            Assert.Equal("required-persisted-field-removed", f.Kind)
            Assert.False(f.Waivable)
            Assert.False(f.Waived)
        }

        // 5b. Deprecated persisted field with x-deprecated-since only 1 month ago -> FAILS even with schema-break-ok.
        {
            using let pair = CompatFixturePair()
            let baseEvents = PersistEventWithData(
                "{\"type\":\"object\",\"properties\":{\"oldText\":{\"type\":\"string\",\"deprecated\":true,\"x-deprecated-since\":\"2026-11-10\"},\"newText\":{\"type\":\"string\"}}}",
                "experimental"
            )
            let candEvents = PersistEventWithData(
                "{\"type\":\"object\",\"properties\":{\"newText\":{\"type\":\"string\"}}}",
                "experimental"
            )
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"}, clock)
            Assert.True(report.HasBlocking)
            Assert.False(Assert.Single(report.Findings).Waived)
        }

        // 5c. Deprecated persisted field with x-deprecated-since >= 2 months ago -> PASSES!
        {
            using let pair = CompatFixturePair()
            let baseEvents = PersistEventWithData(
                "{\"type\":\"object\",\"properties\":{\"oldText\":{\"type\":\"string\",\"deprecated\":true,\"x-deprecated-since\":\"2026-10-01\"},\"newText\":{\"type\":\"string\"}}}",
                "experimental"
            )
            let candEvents = PersistEventWithData(
                "{\"type\":\"object\",\"properties\":{\"newText\":{\"type\":\"string\"}}}",
                "experimental"
            )
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string](), clock)
            Assert.Empty(report.Findings)
            Assert.False(report.HasBlocking)
        }

        // 5d. Removing an active (non-deprecated) optional field on experimental persistable event -> FAILS even with schema-break-ok.
        {
            using let pair = CompatFixturePair()
            let baseEvents = PersistEventWithData(
                "{\"type\":\"object\",\"properties\":{\"note\":{\"type\":\"string\"}}}",
                "experimental"
            )
            let candEvents = PersistEventWithData("{\"type\":\"object\",\"properties\":{}}", "experimental")
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"}, clock)
            Assert.True(report.HasBlocking)
            Assert.False(Assert.Single(report.Findings).Waived)
        }
    }

    // Issue 6: Persisted collection and constraint widening (all 4 review probes).
    @Theory
    @InlineData("additionalProperties-to-true")
    @InlineData("items-to-true")
    @InlineData("remove-additionalItems-false")
    @InlineData("remove-maximum")
    public func PersistedCollectionAndBoundWideningIsNeverWaived(probe string) {
        using let pair = CompatFixturePair()
        var baseData = ""
        var candData = ""
        switch probe {
            case "additionalProperties-to-true" {
                baseData = "{\"type\":\"object\",\"properties\":{\"meta\":{\"type\":\"object\",\"additionalProperties\":{\"type\":\"integer\"}}}}"
                candData = "{\"type\":\"object\",\"properties\":{\"meta\":{\"type\":\"object\",\"additionalProperties\":true}}}"
            }
            case "items-to-true" {
                baseData = "{\"type\":\"object\",\"properties\":{\"nums\":{\"type\":\"array\",\"items\":{\"type\":\"integer\"}}}}"
                candData = "{\"type\":\"object\",\"properties\":{\"nums\":{\"type\":\"array\",\"items\":true}}}"
            }
            case "remove-additionalItems-false" {
                baseData = "{\"type\":\"object\",\"properties\":{\"pair\":{\"type\":\"array\",\"items\":[{\"type\":\"string\"},{\"type\":\"integer\"}],\"additionalItems\":false}}}"
                candData = "{\"type\":\"object\",\"properties\":{\"pair\":{\"type\":\"array\",\"items\":[{\"type\":\"string\"},{\"type\":\"integer\"}]}}}"
            }
            case "remove-maximum" {
                baseData = "{\"type\":\"object\",\"properties\":{\"score\":{\"type\":\"integer\",\"maximum\":100}}}"
                candData = "{\"type\":\"object\",\"properties\":{\"score\":{\"type\":\"integer\"}}}"
            }
            default {
                throw InvalidOperationException(probe)
            }
        }
        SeedMinimal(pair, MinimalApi(), PersistEventWithData(baseData, "experimental"))
        pair.WriteCandRaw("session-events.schema.json", PersistEventWithData(candData, "experimental"))

        let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
        Assert.True(report.HasBlocking)
        let f = Assert.Single(report.Findings)
        Assert.Equal("persisted-field-widened", f.Kind)
        Assert.False(f.Waivable)
        Assert.False(f.Waived)
    }

    // Issue 7: Event reference traversal (complete envelope traversal & $ref'd event branch stability).
    @Fact
    public func EnvelopeReferencedEnumWideningAndRefdEventBranchStabilityLoweringAreCaught() {
        // 7a. Widening closed enum referenced by SessionEventEnvelope.
        {
            using let pair = CompatFixturePair()
            let baseEvents =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"Origin\":{\"type\":\"string\",\"enum\":[\"root\",\"subagent\"]}," +
                "\"SessionEventEnvelope\":{\"type\":\"object\",\"required\":[\"id\",\"timestamp\",\"parentId\",\"type\",\"data\"]," +
                "\"properties\":{\"id\":{\"type\":\"string\"},\"timestamp\":{\"type\":\"string\"},\"parentId\":{\"type\":[\"string\",\"null\"]}," +
                "\"type\":{\"type\":\"string\"},\"data\":{},\"origin\":{\"$$ref\":\"#/definitions/Origin\"}}}" +
                "},\"oneOf\":[]}"
            let candEvents = baseEvents.Replace("[\"root\",\"subagent\"]", "[\"root\",\"subagent\",\"bridge\"]")
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(report.HasBlocking)
            let f = Assert.Single(report.Findings)
            Assert.Equal("persisted-field-widened", f.Kind)
            Assert.False(f.Waived)
        }

        // 7b. Lowering stability on a $ref'd event branch.
        {
            using let pair = CompatFixturePair()
            let baseEvents =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"SessionEventEnvelope\":{\"type\":\"object\",\"required\":[\"id\",\"timestamp\",\"parentId\",\"type\",\"data\"]," +
                "\"properties\":{\"id\":{\"type\":\"string\"},\"timestamp\":{\"type\":\"string\"},\"parentId\":{\"type\":[\"string\",\"null\"]},\"type\":{\"type\":\"string\"},\"data\":{}}}," +
                "\"UserMsgEvent\":{\"stability\":\"stable\",\"properties\":{\"type\":{\"const\":\"user.message\"},\"data\":{\"type\":\"object\",\"properties\":{\"text\":{\"type\":\"string\"}}}}}" +
                "},\"oneOf\":[{\"$$ref\":\"#/definitions/UserMsgEvent\"}]}"
            let candEvents = baseEvents.Replace("\"stability\":\"stable\"", "\"stability\":\"experimental\"")
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(report.HasBlocking)
            let f = Assert.Single(report.Findings)
            Assert.Equal("stability-lowered", f.Kind)
            Assert.False(f.Waived)
        }
    }

    // Issue 8: Event payloads must never be mistaken for envelopes (all 3 review probes).
    @Fact
    public func EventPayloadPropertiesNeverMasqueradeAsEnvelopeConstraints() {
        // 8a. "events" map payload with property named "data" and removed required sibling "keep".
        {
            using let pair = CompatFixturePair()
            let baseEvents =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"SessionEventEnvelope\":{\"type\":\"object\",\"required\":[\"id\",\"timestamp\",\"parentId\",\"type\",\"data\"]," +
                "\"properties\":{\"id\":{\"type\":\"string\"},\"timestamp\":{\"type\":\"string\"},\"parentId\":{\"type\":[\"string\",\"null\"]},\"type\":{\"type\":\"string\"},\"data\":{}}}" +
                "},\"events\":{\"custom.ev\":{\"type\":\"object\",\"required\":[\"data\",\"keep\"]," +
                "\"properties\":{\"data\":{\"type\":\"string\"},\"keep\":{\"type\":\"string\"}}}}}"
            let candEvents =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"SessionEventEnvelope\":{\"type\":\"object\",\"required\":[\"id\",\"timestamp\",\"parentId\",\"type\",\"data\"]," +
                "\"properties\":{\"id\":{\"type\":\"string\"},\"timestamp\":{\"type\":\"string\"},\"parentId\":{\"type\":[\"string\",\"null\"]},\"type\":{\"type\":\"string\"},\"data\":{}}}" +
                "},\"events\":{\"custom.ev\":{\"type\":\"object\",\"required\":[\"data\"]," +
                "\"properties\":{\"data\":{\"type\":\"string\"}}}}}"
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(report.HasBlocking)
            let f = Assert.Single(report.Findings)
            Assert.Equal("required-persisted-field-removed", f.Kind)
            Assert.Contains("keep", f.Path, StringComparison.Ordinal)
        }

        // 8b. Durable payload with a payload property ephemeral: {const: true} stays persistable (removing sibling required field fails even with schema-break-ok).
        {
            using let pair = CompatFixturePair()
            let baseEvents = PersistEventWithData(
                "{\"type\":\"object\",\"required\":[\"ephemeral\",\"payloadId\"]," +
                "\"properties\":{\"ephemeral\":{\"const\":true},\"payloadId\":{\"type\":\"string\"}}}",
                "experimental"
            )
            let candEvents = PersistEventWithData(
                "{\"type\":\"object\",\"required\":[\"ephemeral\"]," +
                "\"properties\":{\"ephemeral\":{\"const\":true}}}",
                "experimental"
            )
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(report.HasBlocking)
            let f = Assert.Single(report.Findings)
            Assert.Equal("required-persisted-field-removed", f.Kind)
            Assert.False(f.Waived)
        }

        // 8c. Envelope ephemeral: {const: true} expressed via allOf and then removed -> event-made-persisted.
        {
            using let pair = CompatFixturePair()
            let baseEvents =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"SessionEventEnvelope\":{\"type\":\"object\",\"required\":[\"id\",\"timestamp\",\"parentId\",\"type\",\"data\"]," +
                "\"properties\":{\"id\":{\"type\":\"string\"},\"timestamp\":{\"type\":\"string\"},\"parentId\":{\"type\":[\"string\",\"null\"]},\"type\":{\"type\":\"string\"},\"data\":{}}}," +
                "\"AlwaysEphemeral\":{\"required\":[\"ephemeral\"],\"properties\":{\"ephemeral\":{\"const\":true}}}" +
                "},\"oneOf\":[{\"stability\":\"stable\",\"allOf\":[{\"$$ref\":\"#/definitions/AlwaysEphemeral\"}," +
                "{\"properties\":{\"type\":{\"const\":\"stream.tick\"},\"data\":{\"type\":\"object\"}}}]}]}"
            let candEvents = baseEvents.Replace("{\"$$ref\":\"#/definitions/AlwaysEphemeral\"},", "")
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(report.HasBlocking)
            let f = Assert.Single(report.Findings)
            Assert.Equal("event-made-persisted", f.Kind)
            Assert.False(f.Waived)
        }
    }

    // Issue 9: Request vs Response compatibility direction (both review probes).
    @Fact
    public func RequestAndResponseVarianceIsEnforcedAccurately() {
        // 9a. Response (result) making a previously required field optional -> field-made-optional (blocking on stable).
        {
            using let pair = CompatFixturePair()
            let baseApi =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{}," +
                "\"server\":{\"ping\":{\"rpcMethod\":\"ping\",\"description\":\"Ping\",\"stability\":\"stable\",\"feature\":\"core\"," +
                "\"params\":{\"type\":\"object\",\"required\":[\"nonce\"],\"properties\":{\"nonce\":{\"type\":\"string\"}}}," +
                "\"result\":{\"type\":\"object\",\"required\":[\"ok\"],\"properties\":{\"ok\":{\"type\":\"boolean\"}}}}}," +
                "\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
            // Making request param 'nonce' optional is allowed; making result field 'ok' optional is breaking!
            let candApi =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{}," +
                "\"server\":{\"ping\":{\"rpcMethod\":\"ping\",\"description\":\"Ping\",\"stability\":\"stable\",\"feature\":\"core\"," +
                "\"params\":{\"type\":\"object\",\"properties\":{\"nonce\":{\"type\":\"string\"}}}," +
                "\"result\":{\"type\":\"object\",\"properties\":{\"ok\":{\"type\":\"boolean\"}}}}}," +
                "\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
            SeedMinimal(pair, baseApi, MinimalEvents())
            pair.WriteCandRaw("api.schema.json", candApi)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(report.HasBlocking)
            let f = Assert.Single(report.Findings)
            Assert.Equal("field-made-optional", f.Kind)
            Assert.Contains("/result/properties/ok", f.Path, StringComparison.Ordinal)
        }

        // 9b. Adding params with anyOf where EVERY alternative requires at least one field -> params-added-required.
        {
            using let pair = CompatFixturePair()
            let baseApi =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{}," +
                "\"server\":{\"ping\":{\"rpcMethod\":\"ping\",\"description\":\"Ping\",\"stability\":\"stable\",\"feature\":\"core\"," +
                "\"result\":{\"type\":\"object\"}}},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
            let candApi =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{}," +
                "\"server\":{\"ping\":{\"rpcMethod\":\"ping\",\"description\":\"Ping\",\"stability\":\"stable\",\"feature\":\"core\"," +
                "\"params\":{\"anyOf\":[" +
                "{\"type\":\"object\",\"required\":[\"a\"],\"properties\":{\"a\":{\"type\":\"string\"}}}," +
                "{\"type\":\"object\",\"required\":[\"b\"],\"properties\":{\"b\":{\"type\":\"integer\"}}}" +
                "]},\"result\":{\"type\":\"object\"}}},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
            SeedMinimal(pair, baseApi, MinimalEvents())
            pair.WriteCandRaw("api.schema.json", candApi)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
            Assert.True(report.HasBlocking)
            Assert.Equal("params-added-required", Assert.Single(report.Findings).Kind)
        }
    }

    // Issue 10: Union siblings, anyOf->oneOf overlap, and reordering unchanged object branches (all 3 probes).
    @Fact
    public func UnionSiblingsOperatorTighteningAndReorderingWorkCorrectly() {
        // 10a. Removing a common sibling property beside unchanged oneOf branches -> field-removed.
        {
            using let pair = CompatFixturePair()
            let baseApi =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"Payload\":{\"type\":\"object\",\"properties\":{\"common\":{\"type\":\"string\"}}," +
                "\"oneOf\":[{\"properties\":{\"a\":{\"type\":\"string\"}}},{\"properties\":{\"b\":{\"type\":\"integer\"}}}]}" +
                "},\"server\":{},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
            let candApi =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"Payload\":{\"type\":\"object\",\"properties\":{}," +
                "\"oneOf\":[{\"properties\":{\"a\":{\"type\":\"string\"}}},{\"properties\":{\"b\":{\"type\":\"integer\"}}}]}" +
                "},\"server\":{},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
            SeedMinimal(pair, baseApi, MinimalEvents())
            pair.WriteCandRaw("api.schema.json", candApi)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
            Assert.True(report.HasBlocking)
            let f = Assert.Single(report.Findings)
            Assert.Equal("field-removed", f.Kind)
            Assert.Contains("common", f.Path, StringComparison.Ordinal)
        }

        // 10b. Tightening anyOf -> oneOf with overlapping branches (number and integer) -> union-narrowed.
        {
            using let pair = CompatFixturePair()
            let baseApi =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"Num\":{\"anyOf\":[{\"type\":\"number\"},{\"type\":\"integer\"}]}" +
                "},\"server\":{},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
            let candApi = baseApi.Replace("\"anyOf\"", "\"oneOf\"")
            SeedMinimal(pair, baseApi, MinimalEvents())
            pair.WriteCandRaw("api.schema.json", candApi)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
            Assert.True(report.HasBlocking)
            Assert.Equal("union-narrowed", Assert.Single(report.Findings).Kind)
        }

        // 10c. Reordering two unchanged non-discriminated object alternatives -> ZERO findings.
        {
            using let pair = CompatFixturePair()
            let branchA = "{\"type\":\"object\",\"required\":[\"a\"],\"properties\":{\"a\":{\"type\":\"string\"}}}"
            let branchB = "{\"type\":\"object\",\"required\":[\"b\"],\"properties\":{\"b\":{\"type\":\"integer\"}}}"
            let baseApi =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"Choice\":{\"oneOf\":[$branchA,$branchB]}" +
                "},\"server\":{},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
            let candApi =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
                "\"Choice\":{\"oneOf\":[$branchB,$branchA]}" +
                "},\"server\":{},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
            SeedMinimal(pair, baseApi, MinimalEvents())
            pair.WriteCandRaw("api.schema.json", candApi)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
            Assert.Empty(report.Errors)
            Assert.Empty(report.Findings)
        }
    }

    // Issue 13: Remote schema root-level breaking changes (e.g., additionalProperties true -> false).
    @Fact
    public func RemoteRootLevelConstraintTighteningIsReported() {
        using let pair = CompatFixturePair()
        SeedMinimal(pair, MinimalApi(), MinimalEvents())
        pair.WriteBaseRaw("remote.schema.json",
            "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"type\":\"object\",\"additionalProperties\":true}"
        )
        pair.WriteCandRaw("remote.schema.json",
            "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"type\":\"object\",\"additionalProperties\":false}"
        )

        let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
        Assert.True(report.HasBlocking)
        let f = Assert.Single(report.Findings)
        Assert.Equal("additional-properties-tightened", f.Kind)
        Assert.Equal("remote.schema.json", f.File)
    }

    // Issue 14: Protocol version bump + >= 2-month deprecation window (bundle & independent remote version).
    @Fact
    public func ProtocolVersionAndTwoMonthDeprecationWindowRulesAreEnforced() {
        let clock = FixedClock(DateTimeOffset(2026, 12, 17, 0, 0, 0, TimeSpan.Zero))

        let deprecatedBaseApi =
            "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{}," +
            "\"server\":{\"legacy\":{\"rpcMethod\":\"legacy\",\"description\":\"Legacy\",\"stability\":\"stable\",\"feature\":\"core\"," +
            "\"deprecated\":true,\"x-deprecated-since\":\"2026-10-01\",\"result\":{}}}," +
            "\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
        let removedCandApi = MinimalApi()

        // 14a. Same protocol version (1 -> 1) -> STILL FAILS even when deprecated >= 2 months!
        {
            using let pair = CompatFixturePair()
            SeedMinimal(pair, deprecatedBaseApi, MinimalEvents())
            pair.WriteCandRaw("api.schema.json", removedCandApi)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"}, clock)
            Assert.True(report.HasBlocking)
            Assert.Equal("method-removed", Assert.Single(report.Findings).Kind)
        }

        // 14b. Protocol version bumped (1 -> 2) AND deprecated >= 2 months (2026-10-01 -> 2026-12-17) -> PASSES!
        {
            using let pair = CompatFixturePair()
            SeedMinimal(pair, deprecatedBaseApi, MinimalEvents())
            pair.WriteCandRaw("protocol-version.json", "{\"version\":2}")
            pair.WriteCandRaw("api.schema.json", removedCandApi)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string](), clock)
            Assert.Empty(report.Errors)
            Assert.Empty(report.Findings)
            Assert.False(report.HasBlocking)
        }

        // 14c. Protocol version bumped (1 -> 2) BUT deprecated < 2 months (2026-11-01 -> 2026-12-17) -> FAILS!
        {
            using let pair = CompatFixturePair()
            SeedMinimal(pair, deprecatedBaseApi.Replace("2026-10-01", "2026-11-01"), MinimalEvents())
            pair.WriteCandRaw("protocol-version.json", "{\"version\":2}")
            pair.WriteCandRaw("api.schema.json", removedCandApi)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"}, clock)
            Assert.True(report.HasBlocking)
            Assert.Equal("method-removed", Assert.Single(report.Findings).Kind)
        }

        // 14d. Independent remote protocol version: bumping protocol-version.json does NOT unlock remote.schema.json;
        // bumping remote.hello protocolVersion (1 -> 2) DOES unlock deprecated >= 2-month stable remote removal!
        {
            using let pair = CompatFixturePair()
            SeedMinimal(pair, MinimalApi(), MinimalEvents())
            let baseRemote =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"server\":{" +
                "\"remote.hello\":{\"rpcMethod\":\"remote.hello\",\"description\":\"Hello\",\"stability\":\"stable\",\"feature\":\"remoteGateway\"," +
                "\"result\":{\"type\":\"object\",\"properties\":{\"protocolVersion\":{\"const\":1}}}}," +
                "\"remote.old\":{\"rpcMethod\":\"remote.old\",\"description\":\"Old\",\"stability\":\"stable\",\"feature\":\"remoteGateway\"," +
                "\"deprecated\":true,\"x-deprecated-since\":\"2026-09-01\",\"result\":{}}},\"definitions\":{}}"
            let candRemoteV1 =
                "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"server\":{" +
                "\"remote.hello\":{\"rpcMethod\":\"remote.hello\",\"description\":\"Hello\",\"stability\":\"stable\",\"feature\":\"remoteGateway\"," +
                "\"result\":{\"type\":\"object\",\"properties\":{\"protocolVersion\":{\"const\":1}}}}},\"definitions\":{}}"
            pair.WriteBaseRaw("remote.schema.json", baseRemote)
            pair.WriteCandRaw("protocol-version.json", "{\"version\":2}")
            pair.WriteCandRaw("remote.schema.json", candRemoteV1)

            let blocked = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"}, clock)
            Assert.True(blocked.HasBlocking)
            Assert.Contains(blocked.Findings, f -> f.File == "remote.schema.json" && f.Kind == "method-removed")

            // Now bump remote.hello protocolVersion const from 1 to 2 directly (independent of protocol-version.json).
            let candRemoteV2 = candRemoteV1.Replace("\"const\":1", "\"const\":2")
            pair.WriteCandRaw("remote.schema.json", candRemoteV2)

            let allowed = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string](), clock)
            Assert.Empty(allowed.Errors)
            Assert.Empty(allowed.Findings)
            Assert.False(allowed.HasBlocking)
        }

        // 14e. Bumping protocol-version.json NEVER waives persisted-event breaks!
        {
            using let pair = CompatFixturePair()
            let baseEvents = PersistEventWithData("{\"type\":\"object\",\"required\":[\"text\"],\"properties\":{\"text\":{\"type\":\"string\"}}}")
            let candEvents = PersistEventWithData("{\"type\":\"object\",\"properties\":{}}")
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("protocol-version.json", "{\"version\":2}")
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"}, clock)
            Assert.True(report.HasBlocking)
            Assert.Equal("required-persisted-field-removed", Assert.Single(report.Findings).Kind)
        }
    }

    // Issue 15: Pattern relaxation vs tightening (API Request vs Persisted Event).
    @Fact
    public func PatternRelaxationAndTighteningAreDistinguishedAccurately() {
        // 15a. API request ^a$ -> ^[ab]$ is a relaxation -> ZERO findings!
        {
            using let pair = CompatFixturePair()
            let baseApi = ApiWithParamPattern("^a$$")
            let candApi = ApiWithParamPattern("^[ab]$$")
            SeedMinimal(pair, baseApi, MinimalEvents())
            pair.WriteCandRaw("api.schema.json", candApi)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
            Assert.Empty(report.Errors)
            Assert.Empty(report.Findings)
        }

        // 15b. API request ^[ab]$ -> ^a$ is tightening -> pattern-tightened!
        {
            using let pair = CompatFixturePair()
            let baseApi = ApiWithParamPattern("^[ab]$$")
            let candApi = ApiWithParamPattern("^a$$")
            SeedMinimal(pair, baseApi, MinimalEvents())
            pair.WriteCandRaw("api.schema.json", candApi)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
            Assert.True(report.HasBlocking)
            Assert.Equal("pattern-tightened", Assert.Single(report.Findings).Kind)
        }

        // 15c. Persisted event ^a$ -> ^[ab]$ is widening -> persisted-field-widened (non-waivable)!
        {
            using let pair = CompatFixturePair()
            let baseEvents = PersistEventWithData("{\"type\":\"object\",\"properties\":{\"code\":{\"type\":\"string\",\"pattern\":\"^a$$\"}}}", "experimental")
            let candEvents = PersistEventWithData("{\"type\":\"object\",\"properties\":{\"code\":{\"type\":\"string\",\"pattern\":\"^[ab]$$\"}}}", "experimental")
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(report.HasBlocking)
            let f = Assert.Single(report.Findings)
            Assert.Equal("persisted-field-widened", f.Kind)
            Assert.False(f.Waived)
        }

        // 15d. Persisted event ^[ab]$ -> ^a$ is tightening -> pattern-tightened (non-waivable)!
        {
            using let pair = CompatFixturePair()
            let baseEvents = PersistEventWithData("{\"type\":\"object\",\"properties\":{\"code\":{\"type\":\"string\",\"pattern\":\"^[ab]$$\"}}}", "experimental")
            let candEvents = PersistEventWithData("{\"type\":\"object\",\"properties\":{\"code\":{\"type\":\"string\",\"pattern\":\"^a$$\"}}}", "experimental")
            SeedMinimal(pair, MinimalApi(), baseEvents)
            pair.WriteCandRaw("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(report.HasBlocking)
            let f = Assert.Single(report.Findings)
            Assert.Equal("pattern-tightened", f.Kind)
            Assert.False(f.Waived)
        }
    }

    // CLI --waive-experimental and --as-of flags end-to-end.
    @Fact
    public async func CompatCliSupportsWaiveExperimentalAndAsOfFlags() Task {
        let cli = typeof(SchemaCompat).Assembly.Location
        let repoRoot = RepoPaths.FindRepoRoot()
        let host = RepoPaths.ResolveDotnetPath()

        using let pair = CompatFixturePair()
        let baseEvents = PersistEventWithData(
            "{\"type\":\"object\",\"properties\":{\"oldText\":{\"type\":\"string\",\"deprecated\":true,\"x-deprecated-since\":\"2026-10-01\"},\"newText\":{\"type\":\"string\"}}}",
            "experimental"
        )
        let candEvents = PersistEventWithData("{\"type\":\"object\",\"properties\":{\"newText\":{\"type\":\"string\"}}}", "experimental")
        SeedMinimal(pair, MinimalApi(), baseEvents)
        pair.WriteCandRaw("session-events.schema.json", candEvents)

        let tooEarly = await RunCli(host, repoRoot, []string{cli, "compat", "--base", pair.BaseDir, "--candidate", pair.CandDir, "--waive-experimental", "--as-of", "2026-11-15"})
        Assert.Equal(1, tooEarly.ExitCode)

        let afterWindow = await RunCli(host, repoRoot, []string{cli, "compat", "--base", pair.BaseDir, "--candidate", pair.CandDir, "--as-of", "2026-12-02"})
        Assert.Equal(0, afterWindow.ExitCode)
    }

    private async func RunCli(host string, workDir string, args []string) Task[ChildProcessResult] {
        let options = ChildProcessOptions(host)
        options.WorkingDirectory = workDir
        options.Arguments.AddRange(args)
        options.Timeout = TimeSpan.FromMinutes(2)
        return await ChildProcessRunner.RunAsync(options)
    }

    private func SeedMinimal(pair CompatFixturePair, apiJson string, eventsJson string) {
        let diagJson = "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{}}"
        pair.WriteBothRaw("protocol-version.json", "{\"version\":1}")
        pair.WriteBothRaw("api.schema.json", apiJson)
        pair.WriteBothRaw("session-events.schema.json", eventsJson)
        pair.WriteBothRaw("lifecycle-diagnostics.schema.json", diagJson)
    }

    private func MinimalApi() string ->
        "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{},\"server\":{},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"

    private func MinimalEvents() string ->
        "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{\"SessionEventEnvelope\":{\"type\":\"object\",\"required\":[\"id\",\"timestamp\",\"parentId\",\"type\",\"data\"],\"properties\":{\"id\":{\"type\":\"string\"},\"timestamp\":{\"type\":\"string\"},\"parentId\":{\"type\":[\"string\",\"null\"]},\"type\":{\"type\":\"string\"},\"data\":{}}}},\"oneOf\":[]}"

    private func PersistEventWithData(dataJson string) string -> PersistEventWithData(dataJson, "stable")

    private func PersistEventWithData(dataJson string, stability string) string {
        return "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
            "\"SessionEventEnvelope\":{\"type\":\"object\",\"required\":[\"id\",\"timestamp\",\"parentId\",\"type\",\"data\"]," +
            "\"properties\":{\"id\":{\"type\":\"string\"},\"timestamp\":{\"type\":\"string\"},\"parentId\":{\"type\":[\"string\",\"null\"]},\"type\":{\"type\":\"string\"},\"data\":{}}}" +
            "},\"oneOf\":[{\"stability\":\"$stability\",\"properties\":{\"type\":{\"const\":\"user.message\"},\"data\":$dataJson}}]}"
    }

    private func ApiWithParamPattern(pattern string) string {
        return "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{},\"server\":{" +
            "\"op\":{\"rpcMethod\":\"op\",\"description\":\"Op\",\"stability\":\"stable\",\"feature\":\"core\"," +
            "\"params\":{\"type\":\"object\",\"properties\":{\"code\":{\"type\":\"string\",\"pattern\":\"$pattern\"}}}," +
            "\"result\":{}}},\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
    }
}

internal class FixedClock : TimeProvider {
    private let utcNow DateTimeOffset
    internal init(utcNow DateTimeOffset) { this.utcNow = utcNow }
    public override func GetUtcNow() DateTimeOffset -> utcNow
}
