package Spike.S11.Tests

import Galaxy.Base.Time
import Galaxy.Testing.Common
import Spike.S11.SqliteYaml
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Text
import System.Text.Encodings.Web
import System.Text.Json
import System.Threading.Tasks
import Xunit

@Collection("Spike.S11.SqliteYaml")
public class SpikeS11StdioTests {
    private let fixture S11ArtifactsFixture
    private let defaultTimeout TimeSpan = TimeSpan.FromSeconds(30)

    public init(fixture S11ArtifactsFixture) {
        this.fixture = fixture
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func DbExecAndQuery_RoundTrip_AndCliDbFlag_Succeed(mode S11RuntimeMode) Task {
        using let dbTemp = TestTempDirectory("s11-roundtrip")
        let dbPath = dbTemp.ChildPath("roundtrip.db")

        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            Array.Empty[string](),
            nil
        )

        // 1. Open file-backed SQLite DB via db.open.
        let openReply = await session.SendRpcRequestAsync(
            1,
            "db.open",
            BuildJsonObject(("path", dbPath)),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](openReply))
            let res = doc.RootElement.GetProperty("result")
            Assert.Equal(dbPath, res.GetProperty("path").GetString())
            Assert.False(string.IsNullOrWhiteSpace(res.GetProperty("sqliteVersion").GetString()))
            Assert.Equal("wal", res.GetProperty("journalMode").GetString())
            Assert.Equal(1L, res.GetProperty("foreignKeys").GetInt64())
            Assert.Equal(5000L, res.GetProperty("busyTimeout").GetInt64())
        }

        // 2. Create table and insert rows with positional and named parameters (including 64-bit integer bounds, float, null, text).
        let createReply = await session.SendRpcRequestAsync(
            2,
            "db.exec",
            BuildJsonObject(("sql", "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT, big INTEGER, ratio REAL, note TEXT);")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](createReply))
            Assert.True(doc.RootElement.TryGetProperty("result", out _))
        }

        let insert1Params = "{\"sql\":\"INSERT INTO items (id, label, big, ratio, note) VALUES ($$1, $$2, $$3, $$4, $$5);\",\"parameters\":[1,\"alpha\",-9223372036854775808,3.25,null]}"
        let insert1Reply = await session.SendRpcRequestAsync(3, "db.exec", insert1Params, defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](insert1Reply))
            Assert.Equal(1, doc.RootElement.GetProperty("result").GetProperty("affectedRows").GetInt32())
        }

        let insert2Params = "{\"sql\":\"INSERT INTO items (id, label, big, ratio, note) VALUES ($$id, $$label, $$big, $$ratio, $$note);\",\"parameters\":{\"$$id\":2,\"$$label\":\"beta\",\"$$big\":9223372036854775807,\"$$ratio\":-0.5,\"$$note\":\"ok\"}}"
        let insert2Reply = await session.SendRpcRequestAsync(4, "db.exec", insert2Params, defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](insert2Reply))
            Assert.Equal(1, doc.RootElement.GetProperty("result").GetProperty("affectedRows").GetInt32())
        }

        // 3. Query rows back and verify exact column names & values.
        let queryReply = await session.SendRpcRequestAsync(
            5,
            "db.query",
            BuildJsonObject(("sql", "SELECT id, label, big, ratio, note FROM items ORDER BY id;")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](queryReply))
            let res = doc.RootElement.GetProperty("result")
            let cols = res.GetProperty("columns")
            Assert.Equal(5, cols.GetArrayLength())
            Assert.Equal("id", cols[0].GetString())
            Assert.Equal("label", cols[1].GetString())
            Assert.Equal("big", cols[2].GetString())
            Assert.Equal("ratio", cols[3].GetString())
            Assert.Equal("note", cols[4].GetString())

            let rows = res.GetProperty("rows")
            Assert.Equal(2, rows.GetArrayLength())
            Assert.Equal(1L, rows[0][0].GetInt64())
            Assert.Equal("alpha", rows[0][1].GetString())
            Assert.Equal(-9223372036854775808L, rows[0][2].GetInt64())
            Assert.Equal(3.25, rows[0][3].GetDouble())
            Assert.Equal(JsonValueKind.Null, rows[0][4].ValueKind)

            Assert.Equal(2L, rows[1][0].GetInt64())
            Assert.Equal("beta", rows[1][1].GetString())
            Assert.Equal(9223372036854775807L, rows[1][2].GetInt64())
            Assert.Equal(-0.5, rows[1][3].GetDouble())
            Assert.Equal("ok", rows[1][4].GetString())
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)

        // 4. Verify --db <path> startup flag opens the same persisted database directly with pragmas applied.
        using let cliSession = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbPath},
            nil
        )
        let persistedReply = await cliSession.SendRpcRequestAsync(
            1,
            "db.query",
            BuildJsonObject(("sql", "SELECT count(*) AS total FROM items;")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](persistedReply))
            Assert.Equal(2L, doc.RootElement.GetProperty("result").GetProperty("rows")[0][0].GetInt64())
        }
        let cliExit = await cliSession.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, cliExit.ExitCode)
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func Pragmas_ReadBackExactExpectedValues(mode S11RuntimeMode) Task {
        using let dbTemp = TestTempDirectory("s11-pragmas")
        let dbPath = dbTemp.ChildPath("pragmas.db")

        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbPath},
            nil
        )

        let jmReply = await session.SendRpcRequestAsync(1, "db.query", BuildJsonObject(("sql", "PRAGMA journal_mode;")), defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](jmReply))
            let rows = doc.RootElement.GetProperty("result").GetProperty("rows")
            Assert.Equal(1, rows.GetArrayLength())
            Assert.Equal("wal", rows[0][0].GetString())
        }

        let fkReply = await session.SendRpcRequestAsync(2, "db.query", BuildJsonObject(("sql", "PRAGMA foreign_keys;")), defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](fkReply))
            let rows = doc.RootElement.GetProperty("result").GetProperty("rows")
            Assert.Equal(1, rows.GetArrayLength())
            Assert.Equal(1L, rows[0][0].GetInt64())
        }

        let btReply = await session.SendRpcRequestAsync(3, "db.query", BuildJsonObject(("sql", "PRAGMA busy_timeout;")), defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](btReply))
            let rows = doc.RootElement.GetProperty("result").GetProperty("rows")
            Assert.Equal(1, rows.GetArrayLength())
            Assert.Equal(5000L, rows[0][0].GetInt64())
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func ForeignKeyViolation_IsRejectedCleanlyWithSqliteConstraintError(mode S11RuntimeMode) Task {
        using let dbTemp = TestTempDirectory("s11-fk")
        let dbPath = dbTemp.ChildPath("fk.db")

        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbPath},
            nil
        )

        let ddl = "CREATE TABLE parents (id INTEGER PRIMARY KEY); " +
                  "CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parents(id)); " +
                  "INSERT INTO parents (id) VALUES (1); " +
                  "INSERT INTO children (id, parent_id) VALUES (10, 1);"
        let setupReply = await session.SendRpcRequestAsync(1, "db.exec", BuildJsonObject(("sql", ddl)), defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](setupReply))
            Assert.True(doc.RootElement.TryGetProperty("result", out _))
        }

        // Violate FK constraint with nonexistent parent_id = 999.
        let badReply = await session.SendRpcRequestAsync(
            2,
            "db.exec",
            BuildJsonObject(("sql", "INSERT INTO children (id, parent_id) VALUES (11, 999);")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](badReply))
            Assert.False(doc.RootElement.TryGetProperty("result", out _))
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.SqliteErrorCode, err.GetProperty("code").GetInt32())
            Assert.Contains("FOREIGN KEY constraint failed", err.GetProperty("message").GetString() ?? "", StringComparison.OrdinalIgnoreCase)

            let data = err.GetProperty("data")
            Assert.Equal(19, data.GetProperty("sqliteErrorCode").GetInt32()) // SQLITE_CONSTRAINT
            Assert.Equal(787, data.GetProperty("sqliteExtendedErrorCode").GetInt32()) // SQLITE_CONSTRAINT_FOREIGNKEY
            Assert.False(data.GetProperty("interrupted").GetBoolean())
        }

        // Verify connection remains healthy and child count is unchanged.
        let checkReply = await session.SendRpcRequestAsync(3, "db.query", BuildJsonObject(("sql", "SELECT count(*) FROM children;")), defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](checkReply))
            Assert.Equal(1L, doc.RootElement.GetProperty("result").GetProperty("rows")[0][0].GetInt64())
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func Fts5VirtualTable_AndMatch_ReturnsExpectedRankedRows(mode S11RuntimeMode) Task {
        using let dbTemp = TestTempDirectory("s11-fts5")
        let dbPath = dbTemp.ChildPath("fts5.db")

        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbPath},
            nil
        )

        let setupSql =
            "CREATE VIRTUAL TABLE docs_fts USING fts5(title, body); " +
            "INSERT INTO docs_fts (title, body) VALUES ('sqlite-aot', 'SQLite with NativeAOT and SQLite FTS5 indexing in WAL journal mode.'); " +
            "INSERT INTO docs_fts (title, body) VALUES ('yaml-reader', 'Deterministic YAML front matter parser without reflection.'); " +
            "INSERT INTO docs_fts (title, body) VALUES ('sqlite-only', 'SQLite busy timeout and foreign key enforcement.'); " +
            "INSERT INTO docs_fts (title, body) VALUES ('nativeaot-notes', 'NativeAOT trimming with full TrimMode and SQLite native assets.');"
        let setupReply = await session.SendRpcRequestAsync(1, "db.exec", BuildJsonObject(("sql", setupSql)), defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](setupReply))
            Assert.True(doc.RootElement.TryGetProperty("result", out _))
        }

        // Boolean MATCH query with bm25 ranking.
        let matchReply = await session.SendRpcRequestAsync(
            2,
            "db.query",
            BuildJsonObject(("sql", "SELECT title FROM docs_fts WHERE docs_fts MATCH 'sqlite AND nativeaot' ORDER BY bm25(docs_fts), title;")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](matchReply))
            let rows = doc.RootElement.GetProperty("result").GetProperty("rows")
            Assert.Equal(2, rows.GetArrayLength())
            let titles = []string{rows[0][0].GetString() ?? "", rows[1][0].GetString() ?? ""}
            Assert.Contains("sqlite-aot", titles)
            Assert.Contains("nativeaot-notes", titles)
            // 'sqlite-aot' mentions sqlite twice + in title, so bm25 ranks it first (most negative score).
            Assert.Equal("sqlite-aot", titles[0])
        }

        // Phrase MATCH query.
        let phraseReply = await session.SendRpcRequestAsync(
            3,
            "db.query",
            BuildJsonObject(("sql", "SELECT title FROM docs_fts WHERE docs_fts MATCH '\"journal mode\"';")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](phraseReply))
            let rows = doc.RootElement.GetProperty("result").GetProperty("rows")
            Assert.Equal(1, rows.GetArrayLength())
            Assert.Equal("sqlite-aot", rows[0][0].GetString())
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func ClockDrivenInterrupt_RecursiveCte_InterruptsCleanlyAndNextQuerySucceeds(
        mode S11RuntimeMode
    ) Task {
        using let dbTemp = TestTempDirectory("s11-interrupt")
        let dbPath = dbTemp.ChildPath("interrupt.db")

        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 17, 0, 0, 0, TimeSpan.Zero))
        let wallWatch = Stopwatch.StartNew()

        using let session = S11ProcessSession.Start(
            fixture.GetClockHookInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbPath},
            clock
        )
        Assert.NotNull(session.ClockServer)
        Assert.True(
            session.ClockServer!!.WaitForClientConnected(TimeSpan.FromSeconds(15)),
            "Child process ($mode) did not complete clock hook handshake."
        )

        // 1. Start the long recursive CTE query with a 5 s deadline driven by ManualTimeProvider,
        //    followed immediately by ping(id=2). Receiving pong(id=2) deterministically proves
        //    the 5 s timer is registered on ManualTimeProvider before we advance the clock.
        let cteParams =
            "{\"sql\":\"WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 50000000) SELECT sum(x) FROM cnt\",\"timeoutMs\":5000}"
        await session.WriteRpcRequestAsync(1, "db.query", cteParams, defaultTimeout)
        await session.WriteRpcRequestAsync(2, "ping", nil, defaultTimeout)

        let pong1 = await session.ReadNextFrameAsync(defaultTimeout)
        Assert.NotNull(pong1)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](pong1!!))
            Assert.Equal(2, doc.RootElement.GetProperty("id").GetInt32())
            Assert.True(doc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
        }

        // 2. Advance clock by 4 s (still under 5 s deadline) and verify ping(id=3) still returns
        //    ahead of id=1 (confirming no premature interrupt before deadline).
        clock.Advance(TimeSpan.FromSeconds(4))
        await session.WriteRpcRequestAsync(3, "ping", nil, defaultTimeout)

        let pong2 = await session.ReadNextFrameAsync(defaultTimeout)
        Assert.NotNull(pong2)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](pong2!!))
            Assert.Equal(3, doc.RootElement.GetProperty("id").GetInt32())
            Assert.True(doc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
        }

        // 3. Advance clock past the 5 s deadline -> sqlite3_interrupt fires cleanly.
        clock.Advance(TimeSpan.FromSeconds(2))

        let interruptReply = await session.ReadNextFrameAsync(defaultTimeout)
        Assert.NotNull(interruptReply)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](interruptReply!!))
            Assert.Equal(1, doc.RootElement.GetProperty("id").GetInt32())
            Assert.False(doc.RootElement.TryGetProperty("result", out _))
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.SqliteInterruptedCode, err.GetProperty("code").GetInt32())
            // Confirm native e_sqlite3 actually interrupted the active SQLite bytecode loop (SQLite Error 9).
            Assert.Contains("SQLite Error 9", err.GetProperty("message").GetString() ?? "", StringComparison.Ordinal)
            let data = err.GetProperty("data")
            Assert.Equal(SqliteDatabaseHost.SqliteInterruptCode, data.GetProperty("sqliteErrorCode").GetInt32())
            Assert.True(data.GetProperty("interrupted").GetBoolean())
        }

        // 4. Immediately execute another db.query on the exact SAME SqliteConnection -> must succeed cleanly!
        let followUpReply = await session.SendRpcRequestAsync(
            4,
            "db.query",
            BuildJsonObject(("sql", "SELECT 42 AS answer, 'healthy-after-interrupt' AS status;")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](followUpReply))
            let res = doc.RootElement.GetProperty("result")
            let cols = res.GetProperty("columns")
            Assert.Equal("answer", cols[0].GetString())
            Assert.Equal("status", cols[1].GetString())
            let rows = res.GetProperty("rows")
            Assert.Equal(1, rows.GetArrayLength())
            Assert.Equal(42L, rows[0][0].GetInt64())
            Assert.Equal("healthy-after-interrupt", rows[0][1].GetString())
        }

        // 5. Fast query with timeoutMs disposes its timer cleanly so advancing the clock later never interrupts the next query.
        let fastWithTimeoutReply = await session.SendRpcRequestAsync(
            5,
            "db.query",
            "{\"sql\":\"SELECT 7 AS ok;\",\"timeoutMs\":5000}",
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](fastWithTimeoutReply))
            Assert.Equal(7L, doc.RootElement.GetProperty("result").GetProperty("rows")[0][0].GetInt64())
        }
        clock.Advance(TimeSpan.FromSeconds(10))
        let afterAdvanceReply = await session.SendRpcRequestAsync(
            6,
            "db.query",
            BuildJsonObject(("sql", "SELECT 99 AS still_ok;")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](afterAdvanceReply))
            Assert.Equal(99L, doc.RootElement.GetProperty("result").GetProperty("rows")[0][0].GetInt64())
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        wallWatch.Stop()
        Assert.Equal(0, exitSummary.ExitCode)
        Assert.True(
            wallWatch.Elapsed < TimeSpan.FromSeconds(15),
            "Clock-driven SQLite interrupt test took too long in wall time on $mode: ${wallWatch.Elapsed}."
        )
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func YamlFixtures_FrontMatterAndRecording_MatchExpectedGoldens(mode S11RuntimeMode) Task {
        let cases = [](string, string){
            ("front-matter.yaml", "front-matter.expected.json"),
            ("replay-recording.yaml", "replay-recording.expected.json")
        }

        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            Array.Empty[string](),
            nil
        )

        var reqId = 1
        for entry in cases {
            let (inputFile, expectedFile) = entry
            let yamlText = File.ReadAllText(fixture.InputPath("yaml", inputFile), UTF8Encoding(false))
            let expectedPath = fixture.ExpectedGoldenPath("yaml", expectedFile)

            let replyBytes = await session.SendRpcRequestAsync(
                reqId,
                "yaml.parse",
                BuildJsonObject(("yaml", yamlText)),
                defaultTimeout
            )
            reqId += 1

            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](replyBytes))
            let result = doc.RootElement.GetProperty("result")
            Assert.False(result.GetProperty("hasDisallowedFeatures").GetBoolean())
            Assert.Equal(0, result.GetProperty("anchors").GetArrayLength())
            Assert.Equal(0, result.GetProperty("aliases").GetArrayLength())
            Assert.Equal(0, result.GetProperty("tags").GetArrayLength())

            let prettyActual = PrettyPrintJson(result.GetRawText()) + "\n"
            GoldenAssert.MatchesFile(expectedPath, prettyActual)
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func YamlAnchorsAliasesTags_ReportsExactOneBasedLineNumbers(mode S11RuntimeMode) Task {
        let yamlText = File.ReadAllText(fixture.InputPath("yaml", "anchors-aliases-tags.yaml"), UTF8Encoding(false))
        let expectedPath = fixture.ExpectedGoldenPath("yaml", "anchors-aliases-tags.expected.json")

        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            Array.Empty[string](),
            nil
        )

        let replyBytes = await session.SendRpcRequestAsync(
            1,
            "yaml.parse",
            BuildJsonObject(("yaml", yamlText)),
            defaultTimeout
        )

        using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](replyBytes))
        let result = doc.RootElement.GetProperty("result")
        Assert.True(result.GetProperty("hasDisallowedFeatures").GetBoolean())

        // Exact 1-based line assertions for anchors (&).
        let anchors = result.GetProperty("anchors")
        Assert.Equal(3, anchors.GetArrayLength())
        AssertFeature(anchors[0], "anchor", "default_config", 2)
        AssertFeature(anchors[1], "anchor", "shared_label", 5)
        AssertFeature(anchors[2], "anchor", "inline_anchor", 13)

        // Exact 1-based line assertions for aliases (*).
        let aliases = result.GetProperty("aliases")
        Assert.Equal(3, aliases.GetArrayLength())
        AssertFeature(aliases[0], "alias", "default_config", 7)
        AssertFeature(aliases[1], "alias", "shared_label", 9)
        AssertFeature(aliases[2], "alias", "inline_anchor", 13)

        // Exact 1-based line assertions for tags (! / !! / !<...>).
        let tags = result.GetProperty("tags")
        Assert.Equal(5, tags.GetArrayLength())
        AssertFeature(tags[0], "tag", "!!int", 3)
        AssertFeature(tags[1], "tag", "!mode/strict", 4)
        AssertFeature(tags[2], "tag", "!custom_block", 11)
        AssertFeature(tags[3], "tag", "!inline_tag", 13)
        AssertFeature(tags[4], "tag", "!<tag:yaml.org,2002:str>", 14)

        let prettyActual = PrettyPrintJson(result.GetRawText()) + "\n"
        GoldenAssert.MatchesFile(expectedPath, prettyActual)

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func YamlMalformedInputs_ReturnCleanParseErrorWithExactLine(mode S11RuntimeMode) Task {
        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            Array.Empty[string](),
            nil
        )

        // Tab indentation on line 2.
        let tabReply = await session.SendRpcRequestAsync(
            1,
            "yaml.parse",
            BuildJsonObject(("yaml", "parent:\n\tchild: 1\n")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](tabReply))
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.YamlParseErrorCode, err.GetProperty("code").GetInt32())
            Assert.Equal(2, err.GetProperty("data").GetProperty("line").GetInt32())
        }

        // Unterminated double-quoted string starting at line 3.
        let quoteReply = await session.SendRpcRequestAsync(
            2,
            "yaml.parse",
            BuildJsonObject(("yaml", "a: 1\nb: 2\nc: \"unterminated\n")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](quoteReply))
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.YamlParseErrorCode, err.GetProperty("code").GetInt32())
            Assert.Equal(3, err.GetProperty("data").GetProperty("line").GetInt32())
        }

        // Server remains healthy after parse errors.
        let okReply = await session.SendRpcRequestAsync(3, "ping", nil, defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](okReply))
            Assert.True(doc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Fact
    public async func JitAndNativeAot_ProduceByteIdenticalRpcResponses_AndPositiveBinarySizes() Task {
        Assert.True(fixture.AotBinarySizeBytes > 0L, "Expected positive NativeAOT Release binary size.")
        Assert.True(fixture.NativeSqliteLibrarySizeBytes > 0L, "Expected positive bundled native e_sqlite3 library size.")

        let jitReplies = await RunParityScriptAsync(S11RuntimeMode.Jit)
        let aotReplies = await RunParityScriptAsync(S11RuntimeMode.NativeAot)

        Assert.Equal(jitReplies.Count, aotReplies.Count)
        for i in 0 ... jitReplies.Count {
            Assert.Equal(jitReplies[i], aotReplies[i])
        }
    }

    @Fact
    public func YamlNodeReader_InProcessEdgeCases_BlockScalarsFlowCommentsAndUnicodeEscapes() {
        // Explicit indent + keep chomping (|+2) and strip chomping (>-)
        let blockYaml =
            "lit_keep: |+2\n" +
            "    indented\n" +
            "  base\n" +
            "\n" +
            "fold_strip: >-\n" +
            "  line one\n" +
            "  line two\n" +
            "\n" +
            "  para two\n" +
            "escaped: \"A=\\u0041 rocket=\\U0001F680 tab=\\t\"\n" +
            "flow_multi: [\n" +
            "  1, # first\n" +
            "  {k: 'v''s'}, # second\n" +
            "]\n" +
            "nested_seq:\n" +
            "  - - x\n" +
            "    - y\n" +
            "fold_code: >-\n" +
            "  intro\n" +
            "\n" +
            "    code1\n" +
            "    code2\n" +
            "\n" +
            "  outro\n"
        let parsed = YamlNodeReader.Parse(blockYaml)
        Assert.False(parsed.HasDisallowedFeatures)
        Assert.Equal("mapping", parsed.Root.Kind)

        let entries = parsed.Root.Entries!!
        Assert.Equal(6, entries.Count)
        Assert.Equal("  indented\nbase\n\n", entries[0].Value.Value)
        Assert.Equal("literal", entries[0].Value.Style)
        Assert.Equal("line one line two\npara two", entries[1].Value.Value)
        Assert.Equal("folded", entries[1].Value.Style)
        Assert.Equal("A=A rocket=" + char.ConvertFromUtf32(0x1F680) + " tab=\t", entries[2].Value.Value)
        Assert.Equal("doubleQuoted", entries[2].Value.Style)
        Assert.Equal("sequence", entries[3].Value.Kind)
        Assert.Equal(2, entries[3].Value.Items!!.Count)
        Assert.Equal("v's", entries[3].Value.Items!![1].Entries!![0].Value.Value)
        Assert.Equal("sequence", entries[4].Value.Kind)
        Assert.Equal("sequence", entries[4].Value.Items!![0].Kind)
        Assert.Equal("x", entries[4].Value.Items!![0].Items!![0].Value)
        Assert.Equal("y", entries[4].Value.Items!![0].Items!![1].Value)
        Assert.Equal("intro\n\n  code1\n  code2\n\noutro", entries[5].Value.Value)

        // Verify alias used as a mapping key is detected with exact 1-based line numbers in both block and flow forms.
        let aliasKeyYaml = "k: &ka key\n*ka: 1\nflow: {*ka: 2}\n"
        let aliasParsed = YamlNodeReader.Parse(aliasKeyYaml)
        Assert.True(aliasParsed.HasDisallowedFeatures)
        Assert.Equal(1, aliasParsed.Anchors.Count)
        Assert.Equal(1, aliasParsed.Anchors[0].Line)
        Assert.Equal(2, aliasParsed.Aliases.Count)
        Assert.Equal(2, aliasParsed.Aliases[0].Line)
        Assert.Equal(3, aliasParsed.Aliases[1].Line)
    }

    private async func RunParityScriptAsync(mode S11RuntimeMode) Task[List[string]] {
        using let dbTemp = TestTempDirectory("s11-parity")
        let dbPath = dbTemp.ChildPath("parity.db")

        let frontMatter = File.ReadAllText(fixture.InputPath("yaml", "front-matter.yaml"), UTF8Encoding(false))
        let recording = File.ReadAllText(fixture.InputPath("yaml", "replay-recording.yaml"), UTF8Encoding(false))
        let anchors = File.ReadAllText(fixture.InputPath("yaml", "anchors-aliases-tags.yaml"), UTF8Encoding(false))

        let replies = List[string]()
        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbPath},
            nil
        )

        let requests = [](string, string?){
            ("ping", nil),
            ("db.query", BuildJsonObject(("sql", "PRAGMA journal_mode;"))),
            ("db.query", BuildJsonObject(("sql", "PRAGMA foreign_keys;"))),
            ("db.query", BuildJsonObject(("sql", "PRAGMA busy_timeout;"))),
            ("db.exec", BuildJsonObject(("sql", "CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p(id)); INSERT INTO p VALUES (1); INSERT INTO c VALUES (10, 1);"))),
            ("db.exec", BuildJsonObject(("sql", "INSERT INTO c VALUES (11, 999);"))),
            ("db.exec", BuildJsonObject(("sql", "CREATE VIRTUAL TABLE f USING fts5(k, v); INSERT INTO f VALUES ('a', 'sqlite nativeaot'), ('b', 'yaml reader');"))),
            ("db.query", BuildJsonObject(("sql", "SELECT k FROM f WHERE f MATCH 'sqlite' ORDER BY k;"))),
            ("yaml.parse", BuildJsonObject(("yaml", frontMatter))),
            ("yaml.parse", BuildJsonObject(("yaml", recording))),
            ("yaml.parse", BuildJsonObject(("yaml", anchors))),
            ("yaml.parse", BuildJsonObject(("yaml", "bad:\n\tindent: 1\n")))
        }

        var id = 1
        for req in requests {
            let (method, paramsJson) = req
            let raw = await session.SendRpcRequestAsync(id, method, paramsJson, defaultTimeout)
            replies.Add(Encoding.UTF8.GetString(raw))
            id += 1
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
        return replies
    }

    private func AssertFeature(elem JsonElement, expectedKind string, expectedName string, expectedLine int32) {
        Assert.Equal(expectedKind, elem.GetProperty("kind").GetString())
        Assert.Equal(expectedName, elem.GetProperty("name").GetString())
        Assert.Equal(expectedLine, elem.GetProperty("line").GetInt32())
    }

    private func BuildJsonObject(pair (string, string)) string {
        let (key, value) = pair
        using let ms = MemoryStream()
        let opts = JsonWriterOptions{ Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping, Indented: false }
        using let writer = Utf8JsonWriter(ms, opts)
        writer.WriteStartObject()
        writer.WriteString(key, value)
        writer.WriteEndObject()
        writer.Flush()
        return Encoding.UTF8.GetString(ms.ToArray())
    }

    private func PrettyPrintJson(rawJson string) string {
        using let doc = JsonDocument.Parse(rawJson)
        using let ms = MemoryStream()
        let opts = JsonWriterOptions{ Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping, Indented: true }
        using let writer = Utf8JsonWriter(ms, opts)
        doc.RootElement.WriteTo(writer)
        writer.Flush()
        return Encoding.UTF8.GetString(ms.ToArray()).Replace("\r\n", "\n", StringComparison.Ordinal)
    }
}
