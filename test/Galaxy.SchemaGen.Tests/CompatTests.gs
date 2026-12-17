package Galaxy.SchemaGen.Tests

import Galaxy.Testing.Common
import Galaxy.Tools.SchemaGen
import System
import System.IO
import System.Linq
import System.Text.Json.Nodes
import System.Threading.Tasks
import Xunit

public class CompatTests {
    @Theory
    @InlineData("method-removed")
    @InlineData("group-removed")
    @InlineData("params-added-required")
    @InlineData("result-removed")
    @InlineData("field-removed")
    @InlineData("required-field-added")
    @InlineData("field-made-required")
    @InlineData("type-changed")
    @InlineData("enum-narrowed")
    @InlineData("union-narrowed")
    @InlineData("definition-removed")
    @InlineData("pattern-tightened")
    @InlineData("additional-properties-tightened")
    @InlineData("stability-lowered")
    @InlineData("required-persisted-field-removed")
    @InlineData("event-type-removed")
    @InlineData("event-made-persisted")
    @InlineData("persisted-field-widened")
    @InlineData("persisted-tuple-item-removed")
    public func EachBreakingKindIsReportedExactly(expectedKind string) {
        using let pair = CompatFixturePair()
        SeedRichBaseline(pair)
        ApplySingleBreakingChange(pair, expectedKind)

        let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
        Assert.Empty(report.Errors)
        Assert.True(report.HasBlocking, "Expected blocking finding '$expectedKind', found none.")
        let kinds = report.Findings.Select(f -> f.Kind).Distinct(StringComparer.Ordinal).ToArray()
        Assert.Equal([]string{expectedKind}, kinds)
    }

    @Fact
    public func AdditiveChangesReportZeroFindings() {
        using let pair = CompatFixturePair()
        SeedRichBaseline(pair)

        let candApi = pair.ReadCand("api.schema.json")
        // 1. New optional param on method that previously took no params.
        candApi["server"]!!["ping"]!!.AsObject()["params"] = JsonNode.Parse(
            "{\"type\":\"object\",\"properties\":{\"echo\":{\"type\":\"string\"}}}"
        )
        // 2. New optional param on method with existing params.
        candApi["server"]!!["connect"]!!["params"]!!["properties"]!!.AsObject()["trace"] = JsonNode.Parse(
            "{\"type\":\"string\"}"
        )
        // 3. New result field (optional).
        candApi["server"]!!["connect"]!!["result"]!!["properties"]!!.AsObject()["serverTime"] = JsonNode.Parse(
            "{\"type\":\"string\"}"
        )
        // 4. New x-extensible-enum value.
        candApi["definitions"]!!["Currency"]!!["x-extensible-enum"]!!.AsArray().Add(JsonValue.Create("eur"))
        // 5. New discriminated union member.
        candApi["definitions"]!!["Decision"]!!["oneOf"]!!.AsArray().Add(JsonNode.Parse(
            "{\"required\":[\"kind\"],\"properties\":{\"kind\":{\"const\":\"defer\"}}}"
        ))
        // 6. Experimental -> stable promotion.
        candApi["server"]!!["preview"]!!.AsObject()["stability"] = JsonValue.Create("stable")
        pair.WriteCand("api.schema.json", candApi)

        let candEvents = pair.ReadCand("session-events.schema.json")
        // 7. New event type.
        candEvents["oneOf"]!!.AsArray().Add(JsonNode.Parse(
            "{\"stability\":\"experimental\",\"properties\":{\"type\":{\"const\":\"session.note\"},\"data\":{\"type\":\"object\",\"properties\":{\"body\":{\"type\":\"string\"}}}}}"
        ))
        // 8. New optional event field on existing durable event.
        candEvents["definitions"]!!["MessageData"]!!["properties"]!!.AsObject()["subtitle"] = JsonNode.Parse(
            "{\"type\":\"string\"}"
        )
        pair.WriteCand("session-events.schema.json", candEvents)

        // 9. Newly added remote.schema.json.
        pair.WriteCandRaw("remote.schema.json",
            "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"server\":{},\"definitions\":{}}"
        )

        let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
        Assert.Empty(report.Errors)
        Assert.Empty(report.Findings)
        Assert.False(report.HasBlocking)
    }

    @Fact
    public func NestedToDottedRefactorReportsZeroFindings() {
        using let pair = CompatFixturePair()
        SeedRichBaseline(pair)

        let candApi = pair.ReadCand("api.schema.json")
        let replay = candApi["server"]!!["replay"]!!.AsObject()
        let finish = replay["finish"]!!.DeepClone()
        let _ = candApi["server"]!!.AsObject().Remove("replay")
        candApi["server"]!!.AsObject()["replay.finish"] = finish
        pair.WriteCand("api.schema.json", candApi)

        let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
        Assert.Empty(report.Errors)
        Assert.Empty(report.Findings)
    }

    @Fact
    public func WaiverMatrixEnforcesStabilityAndNonWaivableRules() {
        // 1. Removing a stable field fails WITH and WITHOUT schema-break-ok.
        {
            using let pair = CompatFixturePair()
            SeedRichBaseline(pair)
            let candApi = pair.ReadCand("api.schema.json")
            let _ = candApi["server"]!!["connect"]!!["result"]!!["properties"]!!.AsObject().Remove("ok")
            pair.WriteCand("api.schema.json", candApi)

            let withoutLabel = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
            Assert.True(withoutLabel.HasBlocking)
            let finding = Assert.Single(withoutLabel.Findings)
            Assert.Equal("field-removed", finding.Kind)
            Assert.Equal("stable", finding.Stability)
            Assert.False(finding.Waivable)

            let withLabel = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(withLabel.HasBlocking)
            Assert.False(Assert.Single(withLabel.Findings).Waived)
        }

        // 2. Removing an experimental field fails WITHOUT schema-break-ok and passes WITH schema-break-ok.
        {
            using let pair = CompatFixturePair()
            SeedRichBaseline(pair)
            let candApi = pair.ReadCand("api.schema.json")
            let _ = candApi["server"]!!["preview"]!!["result"]!!["properties"]!!.AsObject().Remove("betaFlag")
            pair.WriteCand("api.schema.json", candApi)

            let withoutLabel = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
            Assert.True(withoutLabel.HasBlocking)
            let fNo = Assert.Single(withoutLabel.Findings)
            Assert.Equal("field-removed", fNo.Kind)
            Assert.Equal("experimental", fNo.Stability)
            Assert.True(fNo.Waivable)
            Assert.False(fNo.Waived)

            let withLabel = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.False(withLabel.HasBlocking)
            Assert.Empty(withLabel.BlockingFindings)
            let fYes = Assert.Single(withLabel.WaivedFindings)
            Assert.Equal("field-removed", fYes.Kind)
            Assert.True(fYes.Waived)
        }

        // 3. Removing an x-stability: experimental member on a stable leaf is waivable with schema-break-ok.
        {
            using let pair = CompatFixturePair()
            SeedRichBaseline(pair)
            let candApi = pair.ReadCand("api.schema.json")
            let _ = candApi["server"]!!["connect"]!!["params"]!!["properties"]!!.AsObject().Remove("purpose")
            pair.WriteCand("api.schema.json", candApi)

            let withoutLabel = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
            Assert.True(withoutLabel.HasBlocking)
            let withLabel = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.False(withLabel.HasBlocking)
            Assert.Single(withLabel.WaivedFindings)
        }

        // 4. stability-lowered fails even WITH schema-break-ok (method, property, and session event).
        {
            using let pair = CompatFixturePair()
            SeedRichBaseline(pair)
            let candApi = pair.ReadCand("api.schema.json")
            candApi["server"]!!["ping"]!!.AsObject()["stability"] = JsonValue.Create("experimental")
            candApi["server"]!!["connect"]!!["result"]!!["properties"]!!["ok"]!!.AsObject()["x-stability"] = JsonValue.Create("experimental")
            pair.WriteCand("api.schema.json", candApi)

            let candEvents = pair.ReadCand("session-events.schema.json")
            candEvents["oneOf"]!![0]!!.AsObject()["stability"] = JsonValue.Create("experimental")
            pair.WriteCand("session-events.schema.json", candEvents)

            let withLabel = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(withLabel.HasBlocking)
            Assert.Equal(3, withLabel.BlockingFindings.Length)
            Assert.All(withLabel.Findings, f -> {
                Assert.Equal("stability-lowered", f.Kind)
                Assert.False(f.Waivable)
                Assert.False(f.Waived)
            })
        }
    }

    @Fact
    public func RemoteSchemaIsDiffedWhenPresentAndOptionalWhenAbsent() {
        // Without remote.schema.json, compat runs cleanly on bundle schemas alone.
        using let withoutRemote = CompatFixturePair()
        SeedRichBaseline(withoutRemote)
        let clean = SchemaCompat.CheckDirectories(withoutRemote.BaseDir, withoutRemote.CandDir, Array.Empty[string]())
        Assert.Empty(clean.Errors)
        Assert.Empty(clean.Findings)

        // With remote.schema.json pair removing a stable field -> field-removed (non-waivable).
        using let withRemote = CompatFixturePair()
        SeedRichBaseline(withRemote)
        let remoteJson =
            "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"server\":{" +
            "\"remote.hello\":{\"rpcMethod\":\"remote.hello\",\"description\":\"Hello\",\"stability\":\"stable\",\"feature\":\"remoteGateway\"," +
            "\"result\":{\"type\":\"object\",\"properties\":{\"protocolVersion\":{\"type\":\"integer\"},\"hostId\":{\"type\":\"string\"}}}}," +
            "\"remote.ping\":{\"rpcMethod\":\"remote.ping\",\"description\":\"Ping\",\"stability\":\"experimental\",\"feature\":\"remoteGateway\"," +
            "\"result\":{\"type\":\"object\",\"properties\":{\"nonce\":{\"type\":\"string\"}}}}},\"definitions\":{}}"
        withRemote.WriteBaseRaw("remote.schema.json", remoteJson)
        let candRemote = JsonNode.Parse(remoteJson)!!.AsObject()
        let _ = candRemote["server"]!!["remote.hello"]!!["result"]!!["properties"]!!.AsObject().Remove("hostId")
        withRemote.WriteCand("remote.schema.json", candRemote)

        let stableBreak = SchemaCompat.CheckDirectories(withRemote.BaseDir, withRemote.CandDir, []string{"schema-break-ok"})
        Assert.True(stableBreak.HasBlocking)
        let f = Assert.Single(stableBreak.Findings)
        Assert.Equal("field-removed", f.Kind)
        Assert.Equal("remote.schema.json", f.File)
        Assert.Equal("stable", f.Stability)
        Assert.False(f.Waived)

        // Removing an experimental field in remote.schema.json obeys schema-break-ok.
        let candRemoteExp = JsonNode.Parse(remoteJson)!!.AsObject()
        let _ = candRemoteExp["server"]!!["remote.ping"]!!["result"]!!["properties"]!!.AsObject().Remove("nonce")
        withRemote.WriteCand("remote.schema.json", candRemoteExp)

        let expNoLabel = SchemaCompat.CheckDirectories(withRemote.BaseDir, withRemote.CandDir, Array.Empty[string]())
        Assert.True(expNoLabel.HasBlocking)
        let expWithLabel = SchemaCompat.CheckDirectories(withRemote.BaseDir, withRemote.CandDir, []string{"schema-break-ok"})
        Assert.False(expWithLabel.HasBlocking)
        Assert.Equal("remote.schema.json", Assert.Single(expWithLabel.WaivedFindings).File)

        // Deleting remote.schema.json entirely when present in base is breaking.
        File.Delete(Path.Combine(withRemote.CandDir, "remote.schema.json"))
        let deletedRemote = SchemaCompat.CheckDirectories(withRemote.BaseDir, withRemote.CandDir, []string{"schema-break-ok"})
        Assert.True(deletedRemote.HasBlocking)
        Assert.Contains(deletedRemote.Findings, x -> x.File == "remote.schema.json" && x.Kind == "group-removed")
    }

    @Theory
    @InlineData("required-persisted-field-removed")
    @InlineData("event-type-removed")
    @InlineData("event-made-persisted")
    @InlineData("persisted-field-widened")
    @InlineData("persisted-tuple-item-removed")
    public func PersistedEventBreaksAreNeverWaivedEvenWithLabel(kind string) {
        using let pair = CompatFixturePair()
        SeedRichBaseline(pair)
        ApplySingleBreakingChange(pair, kind)

        let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
        Assert.True(report.HasBlocking)
        let finding = Assert.Single(report.Findings)
        Assert.Equal(kind, finding.Kind)
        Assert.False(finding.Waivable)
        Assert.False(finding.Waived)
    }

    @Fact
    public func ExperimentalPersistableEventRequiredFieldRemovalIsStillNeverWaived() {
        using let pair = CompatFixturePair()
        SeedRichBaseline(pair)
        let baseEvents = pair.ReadCand("session-events.schema.json")
        baseEvents["definitions"]!!.AsObject()["ExpPersistData"] = JsonNode.Parse(
            "{\"type\":\"object\",\"required\":[\"id\"],\"properties\":{\"id\":{\"type\":\"string\"}}}"
        )
        baseEvents["oneOf"]!!.AsArray().Add(JsonNode.Parse(
            "{\"stability\":\"experimental\",\"properties\":{\"type\":{\"const\":\"exp.persisted\"},\"data\":{\"$$ref\":\"#/definitions/ExpPersistData\"}}}"
        ))
        pair.WriteBothRaw("session-events.schema.json", baseEvents.ToJsonString())

        let candEvents = pair.ReadCand("session-events.schema.json")
        let expData = candEvents["definitions"]!!["ExpPersistData"]!!.AsObject()
        let _ = expData["properties"]!!.AsObject().Remove("id")
        expData["required"] = JsonNode.Parse("[]")
        pair.WriteCand("session-events.schema.json", candEvents)

        let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
        Assert.True(report.HasBlocking)
        let finding = Assert.Single(report.Findings)
        Assert.Equal("required-persisted-field-removed", finding.Kind)
        Assert.False(finding.Waivable)
        Assert.False(finding.Waived)
    }

    @Fact
    public func TopLevelGroupRemovalAndExtensibleEnumNarrowingAreReported() {
        using let pair = CompatFixturePair()
        SeedRichBaseline(pair)
        let candApi = pair.ReadCand("api.schema.json")
        let _ = candApi.Remove("clientGlobal")
        candApi["definitions"]!!["Currency"]!!["x-extensible-enum"]!!.AsArray().RemoveAt(1)
        pair.WriteCand("api.schema.json", candApi)

        let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
        Assert.True(report.HasBlocking)
        Assert.Contains(report.Findings, f -> f.Kind == "group-removed" && f.Path == "/clientGlobal" && !f.Waived)
        Assert.Contains(report.Findings, f -> f.Kind == "enum-narrowed" && f.Path.Contains("Currency", StringComparison.Ordinal) && !f.Waived)
    }

    @Theory
    @InlineData("nullable")
    @InlineData("integer-to-number")
    @InlineData("closed-enum-added")
    @InlineData("union-added")
    public func PersistedFieldShapeWideningVariantsAllFailWithLabel(variant string) {
        using let pair = CompatFixturePair()
        SeedRichBaseline(pair)
        let candEvents = pair.ReadCand("session-events.schema.json")
        let props = candEvents["definitions"]!!["MessageData"]!!["properties"]!!.AsObject()
        switch variant {
            case "nullable" {
                props["text"] = JsonNode.Parse("{\"type\":[\"string\",\"null\"]}")
            }
            case "integer-to-number" {
                props["sequence"] = JsonNode.Parse("{\"type\":\"number\"}")
            }
            case "closed-enum-added" {
                props["role"] = JsonNode.Parse("{\"type\":\"string\",\"enum\":[\"user\",\"system\",\"tool\"]}")
            }
            case "union-added" {
                props["tag"] = JsonNode.Parse("{\"oneOf\":[{\"type\":\"string\"},{\"type\":\"integer\"},{\"type\":\"boolean\"}]}")
            }
        }
        pair.WriteCand("session-events.schema.json", candEvents)

        let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
        Assert.True(report.HasBlocking)
        let finding = Assert.Single(report.Findings)
        Assert.Equal("persisted-field-widened", finding.Kind)
        Assert.False(finding.Waivable)
        Assert.False(finding.Waived)
    }

    @Fact
    public func RequiredPersistedFieldRenamePassesOnlyAsDualWrite() {
        // 1. Valid dual-write (new optional + old kept optional with deprecated: true) -> PASSES.
        {
            using let pair = CompatFixturePair()
            SeedRichBaseline(pair)
            let candEvents = pair.ReadCand("session-events.schema.json")
            let msg = candEvents["definitions"]!!["MessageData"]!!.AsObject()
            msg["required"] = JsonNode.Parse("[]")
            let props = msg["properties"]!!.AsObject()
            props["text"]!!.AsObject()["deprecated"] = JsonValue.Create(true)
            props["content"] = JsonNode.Parse("{\"type\":\"string\"}")
            pair.WriteCand("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
            Assert.Empty(report.Errors)
            Assert.Empty(report.Findings)
            Assert.False(report.HasBlocking)
        }

        // 2. Valid dual-write (new required + old kept optional with deprecated: true) -> PASSES.
        {
            using let pair = CompatFixturePair()
            SeedRichBaseline(pair)
            let candEvents = pair.ReadCand("session-events.schema.json")
            let msg = candEvents["definitions"]!!["MessageData"]!!.AsObject()
            msg["required"] = JsonNode.Parse("[\"content\"]")
            let props = msg["properties"]!!.AsObject()
            props["text"]!!.AsObject()["deprecated"] = JsonValue.Create(true)
            props["content"] = JsonNode.Parse("{\"type\":\"string\"}")
            pair.WriteCand("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string]())
            Assert.Empty(report.Errors)
            Assert.Empty(report.Findings)
            Assert.False(report.HasBlocking)
        }

        // 3. Invalid rename: old field optional WITHOUT deprecated: true -> FAILS even with schema-break-ok.
        {
            using let pair = CompatFixturePair()
            SeedRichBaseline(pair)
            let candEvents = pair.ReadCand("session-events.schema.json")
            let msg = candEvents["definitions"]!!["MessageData"]!!.AsObject()
            msg["required"] = JsonNode.Parse("[]")
            msg["properties"]!!.AsObject()["content"] = JsonNode.Parse("{\"type\":\"string\"}")
            pair.WriteCand("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(report.HasBlocking)
            Assert.Equal("required-persisted-field-removed", Assert.Single(report.Findings).Kind)
        }

        // 4. Invalid rename: old field marked deprecated: true while STILL required -> FAILS even with schema-break-ok.
        {
            using let pair = CompatFixturePair()
            SeedRichBaseline(pair)
            let candEvents = pair.ReadCand("session-events.schema.json")
            let msg = candEvents["definitions"]!!["MessageData"]!!.AsObject()
            msg["properties"]!!["text"]!!.AsObject()["deprecated"] = JsonValue.Create(true)
            msg["properties"]!!.AsObject()["content"] = JsonNode.Parse("{\"type\":\"string\"}")
            pair.WriteCand("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(report.HasBlocking)
            Assert.Equal("required-persisted-field-removed", Assert.Single(report.Findings).Kind)
        }

        // 5. Invalid drop: old field made optional with deprecated: true but NO replacement added -> FAILS.
        {
            using let pair = CompatFixturePair()
            SeedRichBaseline(pair)
            let candEvents = pair.ReadCand("session-events.schema.json")
            let msg = candEvents["definitions"]!!["MessageData"]!!.AsObject()
            msg["required"] = JsonNode.Parse("[]")
            msg["properties"]!!["text"]!!.AsObject()["deprecated"] = JsonValue.Create(true)
            pair.WriteCand("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(report.HasBlocking)
            Assert.Equal("required-persisted-field-removed", Assert.Single(report.Findings).Kind)
        }

        // 6. Invalid rename: old field deleted outright -> FAILS even with schema-break-ok.
        {
            using let pair = CompatFixturePair()
            SeedRichBaseline(pair)
            let candEvents = pair.ReadCand("session-events.schema.json")
            let msg = candEvents["definitions"]!!["MessageData"]!!.AsObject()
            msg["required"] = JsonNode.Parse("[\"content\"]")
            let _ = msg["properties"]!!.AsObject().Remove("text")
            msg["properties"]!!.AsObject()["content"] = JsonNode.Parse("{\"type\":\"string\"}")
            pair.WriteCand("session-events.schema.json", candEvents)

            let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"})
            Assert.True(report.HasBlocking)
            Assert.Contains(report.Findings, f -> f.Kind == "required-persisted-field-removed" && !f.Waived)
        }
    }

    @Fact
    public async func CompatCliWorksAgainstGitHeadAndHonorsLabels() Task {
        let cli = typeof(SchemaCompat).Assembly.Location
        let repoRoot = RepoPaths.FindRepoRoot()
        let host = RepoPaths.ResolveDotnetPath()

        // Running against git HEAD on repository schemas succeeds cleanly.
        let headRun = await RunCli(host, repoRoot, []string{cli, "compat", "--base", "HEAD", "--candidate", "schema"}, nil)
        Assert.Equal(0, headRun.ExitCode)

        // Experimental break via CLI: fails without label, fails with empty --labels "", passes with --labels and GITHUB_PR_LABELS.
        using let pair = CompatFixturePair()
        SeedRichBaseline(pair)
        let candApi = pair.ReadCand("api.schema.json")
        let _ = candApi["server"]!!["preview"]!!["result"]!!["properties"]!!.AsObject().Remove("betaFlag")
        pair.WriteCand("api.schema.json", candApi)

        let blocked = await RunCli(host, repoRoot, []string{cli, "compat", "--base", pair.BaseDir, "--candidate", pair.CandDir}, nil)
        Assert.Equal(1, blocked.ExitCode)
        Assert.Contains("field-removed", blocked.StderrUtf8, StringComparison.Ordinal)

        let emptyLabel = await RunCli(host, repoRoot, []string{cli, "compat", "--base", pair.BaseDir, "--candidate", pair.CandDir, "--labels", ""}, nil)
        Assert.Equal(1, emptyLabel.ExitCode)

        let waivedCli = await RunCli(host, repoRoot, []string{cli, "compat", "--base", pair.BaseDir, "--candidate", pair.CandDir, "--labels", "triage, schema-break-ok"}, nil)
        Assert.Equal(0, waivedCli.ExitCode)
        Assert.Contains("[WAIVED: schema-break-ok]", waivedCli.StdoutUtf8, StringComparison.Ordinal)

        let waivedEnv = await RunCli(host, repoRoot, []string{cli, "compat", "--base", pair.BaseDir, "--candidate", pair.CandDir}, "schema-break-ok")
        Assert.Equal(0, waivedEnv.ExitCode)
        Assert.Contains("[WAIVED: schema-break-ok]", waivedEnv.StdoutUtf8, StringComparison.Ordinal)
    }

    private async func RunCli(host string, workDir string, args []string, prLabelsEnv string?) Task[ChildProcessResult] {
        let options = ChildProcessOptions(host)
        options.WorkingDirectory = workDir
        options.Arguments.AddRange(args)
        options.Timeout = TimeSpan.FromMinutes(2)
        if let labels = prLabelsEnv {
            options.EnvironmentVariables["GITHUB_PR_LABELS"] = labels
        } else {
            options.EnvironmentVariables["GITHUB_PR_LABELS"] = ""
        }
        return await ChildProcessRunner.RunAsync(options)
    }

    private func SeedRichBaseline(pair CompatFixturePair) {
        let apiJson =
            "{" +
            "\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\"," +
            "\"title\":\"Galaxy API Test\"," +
            "\"definitions\":{" +
            "  \"Currency\":{\"type\":\"string\",\"x-extensible-enum\":[\"usd\",\"credit\"]}," +
            "  \"Decision\":{\"oneOf\":[" +
            "    {\"required\":[\"kind\"],\"properties\":{\"kind\":{\"const\":\"allow\"}}}," +
            "    {\"required\":[\"kind\",\"reason\"],\"properties\":{\"kind\":{\"const\":\"deny\"},\"reason\":{\"type\":\"string\"}}}" +
            "  ]}," +
            "  \"SharedInfo\":{\"type\":\"object\",\"properties\":{\"id\":{\"type\":\"string\",\"pattern\":\"^[a-z]+$$\"}}}," +
            "  \"Mode\":{\"type\":\"string\",\"enum\":[\"fast\",\"slow\"]}" +
            "}," +
            "\"server\":{" +
            "  \"ping\":{\"rpcMethod\":\"ping\",\"description\":\"Ping\",\"stability\":\"stable\",\"feature\":\"core\"," +
            "    \"result\":{\"type\":\"object\",\"properties\":{\"pong\":{\"type\":\"boolean\"}}}}," +
            "  \"connect\":{\"rpcMethod\":\"connect\",\"description\":\"Connect\",\"stability\":\"stable\",\"feature\":\"core\"," +
            "    \"params\":{\"type\":\"object\",\"properties\":{\"clientName\":{\"type\":\"string\"},\"purpose\":{\"type\":\"string\",\"x-stability\":\"experimental\"}}}," +
            "    \"result\":{\"type\":\"object\",\"properties\":{\"ok\":{\"type\":\"boolean\"},\"mode\":{\"$$ref\":\"#/definitions/Mode\"}}}}," +
            "  \"replay\":{\"finish\":{\"rpcMethod\":\"replay.finish\",\"description\":\"Finish\",\"stability\":\"stable\",\"feature\":\"replay\"," +
            "    \"result\":{\"type\":\"object\",\"properties\":{\"done\":{\"type\":\"boolean\"}}}}}," +
            "  \"preview\":{\"rpcMethod\":\"preview\",\"description\":\"Preview\",\"stability\":\"experimental\",\"feature\":\"server\"," +
            "    \"params\":{\"type\":\"object\",\"properties\":{\"query\":{\"type\":\"string\"}}}," +
            "    \"result\":{\"type\":\"object\",\"properties\":{\"betaFlag\":{\"type\":\"boolean\"}}}}" +
            "}," +
            "\"session\":{}," +
            "\"clientSession\":{}," +
            "\"clientGlobal\":{}" +
            "}"

        let eventsJson =
            "{" +
            "\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\"," +
            "\"definitions\":{" +
            "  \"SessionEventEnvelope\":{" +
            "    \"type\":\"object\",\"required\":[\"id\",\"timestamp\",\"parentId\",\"type\",\"data\"]," +
            "    \"properties\":{\"id\":{\"type\":\"string\"},\"timestamp\":{\"type\":\"string\"},\"parentId\":{\"type\":[\"string\",\"null\"]}," +
            "      \"type\":{\"type\":\"string\"},\"data\":{},\"ephemeral\":{\"type\":\"boolean\"},\"agentId\":{\"type\":\"string\"}}" +
            "  }," +
            "  \"MessageData\":{" +
            "    \"type\":\"object\",\"required\":[\"text\"]," +
            "    \"properties\":{" +
            "      \"text\":{\"type\":\"string\"}," +
            "      \"sequence\":{\"type\":\"integer\"}," +
            "      \"role\":{\"type\":\"string\",\"enum\":[\"user\",\"system\"]}," +
            "      \"tag\":{\"oneOf\":[{\"type\":\"string\"},{\"type\":\"integer\"}]}," +
            "      \"range\":{\"type\":\"array\",\"items\":[{\"type\":\"integer\"},{\"type\":\"integer\"}]}" +
            "    }" +
            "  }" +
            "}," +
            "\"oneOf\":[" +
            "  {\"stability\":\"stable\",\"properties\":{\"type\":{\"const\":\"user.message\"},\"data\":{\"$$ref\":\"#/definitions/MessageData\"}}}," +
            "  {\"stability\":\"stable\",\"required\":[\"ephemeral\"],\"properties\":{\"type\":{\"const\":\"session.idle\"},\"ephemeral\":{\"const\":true},\"data\":{\"type\":\"object\"}}}" +
            "]" +
            "}"

        let diagJson =
            "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{\"LifecycleDiagnostic\":{\"type\":\"object\",\"required\":[\"message\"],\"properties\":{\"message\":{\"type\":\"string\"}}}}}"

        pair.WriteBothRaw("protocol-version.json", "{\"version\":1}")
        pair.WriteBothRaw("api.schema.json", apiJson)
        pair.WriteBothRaw("session-events.schema.json", eventsJson)
        pair.WriteBothRaw("lifecycle-diagnostics.schema.json", diagJson)
    }

    private func ApplySingleBreakingChange(pair CompatFixturePair, kind string) {
        let candApi = pair.ReadCand("api.schema.json")
        let candEvents = pair.ReadCand("session-events.schema.json")
        switch kind {
            case "method-removed" {
                let _ = candApi["server"]!!.AsObject().Remove("ping")
                pair.WriteCand("api.schema.json", candApi)
            }
            case "group-removed" {
                let _ = candApi["server"]!!.AsObject().Remove("replay")
                pair.WriteCand("api.schema.json", candApi)
            }
            case "params-added-required" {
                candApi["server"]!!["ping"]!!.AsObject()["params"] = JsonNode.Parse(
                    "{\"type\":\"object\",\"required\":[\"token\"],\"properties\":{\"token\":{\"type\":\"string\"}}}"
                )
                pair.WriteCand("api.schema.json", candApi)
            }
            case "result-removed" {
                let _ = candApi["server"]!!["ping"]!!.AsObject().Remove("result")
                pair.WriteCand("api.schema.json", candApi)
            }
            case "field-removed" {
                let _ = candApi["server"]!!["connect"]!!["result"]!!["properties"]!!.AsObject().Remove("ok")
                pair.WriteCand("api.schema.json", candApi)
            }
            case "required-field-added" {
                let params = candApi["server"]!!["connect"]!!["params"]!!.AsObject()
                params["required"] = JsonNode.Parse("[\"apiVersion\"]")
                params["properties"]!!.AsObject()["apiVersion"] = JsonNode.Parse("{\"type\":\"string\"}")
                pair.WriteCand("api.schema.json", candApi)
            }
            case "field-made-required" {
                candApi["server"]!!["connect"]!!["params"]!!.AsObject()["required"] = JsonNode.Parse("[\"clientName\"]")
                pair.WriteCand("api.schema.json", candApi)
            }
            case "type-changed" {
                candApi["server"]!!["ping"]!!["result"]!!["properties"]!!.AsObject()["pong"] = JsonNode.Parse("{\"type\":\"string\"}")
                pair.WriteCand("api.schema.json", candApi)
            }
            case "enum-narrowed" {
                candApi["definitions"]!!["Mode"]!!.AsObject()["enum"] = JsonNode.Parse("[\"fast\"]")
                pair.WriteCand("api.schema.json", candApi)
            }
            case "union-narrowed" {
                let oneOf = candApi["definitions"]!!["Decision"]!!["oneOf"]!!.AsArray()
                oneOf.RemoveAt(1)
                pair.WriteCand("api.schema.json", candApi)
            }
            case "definition-removed" {
                let _ = candApi["definitions"]!!.AsObject().Remove("SharedInfo")
                pair.WriteCand("api.schema.json", candApi)
            }
            case "pattern-tightened" {
                candApi["definitions"]!!["SharedInfo"]!!["properties"]!!["id"]!!.AsObject()["pattern"] = JsonValue.Create("^[a-z]{3}$$")
                pair.WriteCand("api.schema.json", candApi)
            }
            case "additional-properties-tightened" {
                candApi["server"]!!["connect"]!!["params"]!!.AsObject()["additionalProperties"] = JsonValue.Create(false)
                pair.WriteCand("api.schema.json", candApi)
            }
            case "stability-lowered" {
                candApi["server"]!!["ping"]!!.AsObject()["stability"] = JsonValue.Create("experimental")
                pair.WriteCand("api.schema.json", candApi)
            }
            case "required-persisted-field-removed" {
                let msg = candEvents["definitions"]!!["MessageData"]!!.AsObject()
                let _ = msg["properties"]!!.AsObject().Remove("text")
                msg["required"] = JsonNode.Parse("[]")
                pair.WriteCand("session-events.schema.json", candEvents)
            }
            case "event-type-removed" {
                candEvents["oneOf"]!!.AsArray().RemoveAt(1)
                pair.WriteCand("session-events.schema.json", candEvents)
            }
            case "event-made-persisted" {
                let idle = candEvents["oneOf"]!![1]!!.AsObject()
                let _ = idle.Remove("required")
                idle["properties"]!!.AsObject()["ephemeral"] = JsonNode.Parse("{\"type\":\"boolean\"}")
                pair.WriteCand("session-events.schema.json", candEvents)
            }
            case "persisted-field-widened" {
                candEvents["definitions"]!!["MessageData"]!!["properties"]!!.AsObject()["text"] = JsonNode.Parse("{\"type\":[\"string\",\"null\"]}")
                pair.WriteCand("session-events.schema.json", candEvents)
            }
            case "persisted-tuple-item-removed" {
                candEvents["definitions"]!!["MessageData"]!!["properties"]!!["range"]!!.AsObject()["items"] = JsonNode.Parse("[{\"type\":\"integer\"}]")
                pair.WriteCand("session-events.schema.json", candEvents)
            }
            default {
                throw InvalidOperationException("Unknown breaking kind test case '$kind'.")
            }
        }
    }
}

internal class CompatFixturePair : IDisposable {
    private let temp TestTempDirectory = TestTempDirectory("compat")
    internal prop BaseDir string
    internal prop CandDir string

    internal init() {
        BaseDir = temp.ChildPath("base")
        CandDir = temp.ChildPath("candidate")
        let _ = Directory.CreateDirectory(BaseDir)
        let _ = Directory.CreateDirectory(CandDir)
    }

    internal func WriteBothRaw(file string, json string) {
        WriteBaseRaw(file, json)
        WriteCandRaw(file, json)
    }

    internal func WriteBaseRaw(file string, json string) {
        File.WriteAllText(Path.Combine(BaseDir, file), json)
    }

    internal func WriteCandRaw(file string, json string) {
        File.WriteAllText(Path.Combine(CandDir, file), json)
    }

    internal func ReadCand(file string) JsonObject {
        return JsonNode.Parse(File.ReadAllText(Path.Combine(CandDir, file)))!!.AsObject()
    }

    internal func WriteCand(file string, node JsonObject) {
        File.WriteAllText(Path.Combine(CandDir, file), node.ToJsonString())
    }

    public func Dispose() {
        temp.Dispose()
    }
}
