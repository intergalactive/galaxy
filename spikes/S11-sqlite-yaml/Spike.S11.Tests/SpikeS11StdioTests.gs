package Spike.S11.Tests

import Galaxy.Base.Time
import Galaxy.Testing.Common
import Microsoft.Data.Sqlite
import Spike.S11.SqliteYaml
import SQLitePCL
import System
import System.Buffers
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.IO.Pipelines
import System.Text
import System.Text.Encodings.Web
import System.Text.Json
import System.Threading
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
        //    followed immediately by ping(id=2). Waiting for both pong(id=2) AND the test-hook
        //    execution-start marker deterministically proves the timer is armed AND native SQLite
        //    execution has started before we advance the clock.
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
        let _ = await session.WaitForStderrLineAsync("TEST_HOOK_QUERY_EXECUTING=1", defaultTimeout)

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
    @InlineData(S11RuntimeMode.Jit, false)
    @InlineData(S11RuntimeMode.NativeAot, false)
    @InlineData(S11RuntimeMode.Jit, true)
    @InlineData(S11RuntimeMode.NativeAot, true)
    public async func ClockDrivenInterrupt_ContendedWriter_StopsBeforeBusyTimeout(
        mode S11RuntimeMode, releaseAfterCancellation bool
    ) Task {
        using let dbTemp = TestTempDirectory("s11-writer-lock")
        let dbPath = dbTemp.ChildPath("writer-lock.db")
        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 17, 0, 0, 0, TimeSpan.Zero))
        using let session = S11ProcessSession.Start(
            fixture.GetClockHookInvocation(mode), fixture.RepoRoot, []string{"--db", dbPath}, clock
        )
        Assert.True(session.ClockServer!!.WaitForClientConnected(defaultTimeout), "No clock handshake on $mode.")
        let setup = await session.SendRpcRequestAsync(
            1, "db.exec", BuildJsonObject(("sql", "CREATE TABLE writes (value INTEGER);")), defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](setup))
            Assert.True(doc.RootElement.TryGetProperty("result", out _))
        }

        let csb = SqliteConnectionStringBuilder()
        csb.DataSource = dbPath
        csb.Pooling = false
        using let blocker = SqliteConnection(csb.ToString())
        blocker.Open()
        {
            using let writeLock = blocker.BeginTransaction(false)
            await session.WriteRpcRequestAsync(
                2, "db.query", "{\"sql\":\"INSERT INTO writes VALUES (1) RETURNING value;\",\"timeoutMs\":60000}",
                defaultTimeout
            )
            let bound = TimeSpan.FromSeconds(3)
            let _ = await session.WaitForStderrLineAsync("TEST_HOOK_QUERY_EXECUTING=2", defaultTimeout)
            try {
                let _ = await session.WaitForStderrLineAsync("TEST_HOOK_QUERY_LOCK_WAIT=2", bound)
            } catch (ex TimeoutException) {
                throw InvalidOperationException("No SQLite lock wait within $bound on $mode.", ex)
            }

            let elapsed = Stopwatch.StartNew()
            clock.Advance(TimeSpan.FromSeconds(61))
            if releaseAfterCancellation {
                writeLock.Rollback()
            }
            var reply ([]uint8)? = nil
            try {
                reply = await session.ReadNextFrameAsync(bound)
            } catch (ex OperationCanceledException) {
                throw InvalidOperationException(
                    "No cancellation reply on $mode after ${elapsed.Elapsed}; released lock: $releaseAfterCancellation.", ex
                )
            }
            elapsed.Stop()
            Assert.True(
                reply != nil && elapsed.Elapsed < bound,
                "Contended writer on $mode did not reply within $bound of cancellation (elapsed ${elapsed.Elapsed}); released lock: $releaseAfterCancellation."
            )
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal(2, doc.RootElement.GetProperty("id").GetInt32())
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.SqliteInterruptedCode, err.GetProperty("code").GetInt32())
            Assert.True(err.GetProperty("data").GetProperty("interrupted").GetBoolean())
            let pragma = await session.SendRpcRequestAsync(
                3, "db.query", BuildJsonObject(("sql", "PRAGMA busy_timeout;")), defaultTimeout
            )
            using let pragmaDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](pragma))
            Assert.Equal(5000L, pragmaDoc.RootElement.GetProperty("result").GetProperty("rows")[0][0].GetInt64())
            if !releaseAfterCancellation {
                writeLock.Rollback()
            }
        }

        let followUp = await session.SendRpcRequestAsync(
            4, "db.query",
            BuildJsonObject(("sql", "INSERT INTO writes VALUES (7); SELECT sum(value) FROM writes;")),
            defaultTimeout
        )
        using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](followUp))
        Assert.Equal(7L, doc.RootElement.GetProperty("result").GetProperty("rows")[0][0].GetInt64())
        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
        Assert.DoesNotContain("TEST_HOOK_QUERY_RETRIED_AFTER_CANCELLATION=2", exit.StderrText)
    }

    @Fact
    public async func ClockDrivenInterrupt_ReleaseLockInsideRetry_DoesNotStepAgain() Task {
        using let dbTemp = TestTempDirectory("s11-release-inside-retry")
        let dbPath = dbTemp.ChildPath("retry.db")
        let clock = ManualTimeProvider()
        using let host = SqliteDatabaseHost()
        let _ = host.Open(dbPath)
        let parameters = Array.Empty[DbParameterBinding]()
        let _ = host.Exec("CREATE TABLE writes (value INTEGER);", parameters)
        let csb = SqliteConnectionStringBuilder()
        csb.DataSource = dbPath
        csb.Pooling = false
        using let blocker = SqliteConnection(csb.ToString())
        blocker.Open()
        using let writeLock = blocker.BeginTransaction(false)
        let pending = host.BeginQuery(
            "INSERT INTO writes VALUES (1);", parameters, 60_000L, clock, CancellationToken.None
        )
        var nativeSteps = 0
        let err = await Assert.ThrowsAsync[SqliteOperationException](async () -> {
            let _ = await host.ExecuteQueryToJsonUtf8Async(pending, 1024, nil, () -> {
                // Force the exact interleave: BUSY, deadline, unlock, then a potential next step.
                Assert.Equal(1, nativeSteps)
                clock.Advance(TimeSpan.FromSeconds(61))
                writeLock.Rollback()
            }, () -> { nativeSteps += 1 })
        })
        Assert.True(err.Interrupted)
        Assert.Equal(1, nativeSteps)
        let probe = host.BeginQuery(
            "SELECT count(*) FROM writes;", parameters, 0L, clock, CancellationToken.None
        )
        let reply = await host.ExecuteQueryToJsonUtf8Async(probe, 1024, nil)
        using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply))
        Assert.Equal(0L, doc.RootElement.GetProperty("rows")[0][0].GetInt64())
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit, false)
    @InlineData(S11RuntimeMode.NativeAot, false)
    @InlineData(S11RuntimeMode.Jit, true)
    @InlineData(S11RuntimeMode.NativeAot, true)
    public async func ClockDrivenInterrupt_DeadlineAtNativeWriteEntry_DoesNotCommit(
        mode S11RuntimeMode, longWrite bool
    ) Task {
        using let dbTemp = TestTempDirectory("s11-native-write-entry")
        let dbPath = dbTemp.ChildPath("native-write-entry.db")
        let clock = ManualTimeProvider()
        using let session = S11ProcessSession.Start(
            fixture.GetClockHookInvocation(mode), fixture.RepoRoot, []string{"--db", dbPath}, clock, true
        )
        Assert.True(session.ClockServer!!.WaitForClientConnected(defaultTimeout), "No clock handshake on $mode.")
        let setup = await session.SendRpcRequestAsync(
            1, "db.exec", BuildJsonObject(("sql", "CREATE TABLE writes (value INTEGER);")), defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](setup))
            Assert.True(doc.RootElement.TryGetProperty("result", out _), doc.RootElement.GetRawText())
        }

        let recursive = "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1000) "
        let sql = if longWrite {
            recursive + "INSERT INTO writes SELECT n FROM seq;"
        } else {
            "INSERT INTO writes VALUES (1);"
        }
        await session.WriteRpcRequestAsync(
            2, "db.query", "{\"sql\":\"$sql\",\"timeoutMs\":1000}", defaultTimeout
        )
        let _ = await session.WaitForStderrLineAsync("TEST_HOOK_QUERY_NATIVE_STEP=2", defaultTimeout)
        // The child has passed the managed check but has not entered sqlite3_step.
        clock.Advance(TimeSpan.FromSeconds(2))
        let reply = await session.ReadNextFrameAsync(defaultTimeout)
        Assert.NotNull(reply)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal(2, doc.RootElement.GetProperty("id").GetInt32())
            Assert.True(doc.RootElement.TryGetProperty("error", out let error), doc.RootElement.GetRawText())
            Assert.Equal(JsonRpcServer.SqliteInterruptedCode, error.GetProperty("code").GetInt32())
            let data = error.GetProperty("data")
            let expected = if longWrite { raw.SQLITE_INTERRUPT } else { raw.SQLITE_CONSTRAINT_COMMITHOOK }
            Assert.Equal(expected, data.GetProperty("sqliteExtendedErrorCode").GetInt32())
        }

        let probe = await session.SendRpcRequestAsync(
            3, "db.query", BuildJsonObject(("sql", "SELECT count(*) FROM writes;")), defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](probe))
            Assert.Equal(0L, doc.RootElement.GetProperty("result").GetProperty("rows")[0][0].GetInt64())
        }
        // The same connection must run enough VM instructions to poll, and then commit.
        let followUp = await session.SendRpcRequestAsync(
            4, "db.exec", BuildJsonObject(("sql", recursive + "INSERT INTO writes SELECT n FROM seq;")), defaultTimeout
        )
        using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](followUp))
        Assert.True(doc.RootElement.TryGetProperty("result", out _), doc.RootElement.GetRawText())
        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func TimedBatch_SlowStatementDoesNotConsumeLaterLockBudget(mode S11RuntimeMode) Task {
        using let dbTemp = TestTempDirectory("s11-statement-lock-budget")
        let dbPath = dbTemp.ChildPath("lock-budget.db")
        let clock = ManualTimeProvider()
        using let session = S11ProcessSession.Start(
            fixture.GetClockHookInvocation(mode), fixture.RepoRoot, []string{"--db", dbPath}, clock
        )
        Assert.True(session.ClockServer!!.WaitForClientConnected(defaultTimeout), "No clock handshake on $mode.")
        let setup = await session.SendRpcRequestAsync(
            1, "db.exec", BuildJsonObject(("sql", "CREATE TABLE writes (value INTEGER);")), defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](setup))
            Assert.True(doc.RootElement.TryGetProperty("result", out _))
        }

        let csb = SqliteConnectionStringBuilder()
        csb.DataSource = dbPath
        csb.Pooling = false
        using let blocker = SqliteConnection(csb.ToString())
        blocker.Open()
        {
            using let writeLock = blocker.BeginTransaction(false)
            await session.WriteRpcRequestAsync(
                2, "db.query",
                "{\"sql\":\"SELECT s11_test_slow_statement(); INSERT INTO writes VALUES ($$value);\",\"parameters\":{\"value\":23},\"timeoutMs\":60000}",
                defaultTimeout
            )
            let _ = await session.WaitForStderrLineAsync("TEST_HOOK_QUERY_LOCK_WAIT=2", defaultTimeout)
            writeLock.Rollback()
        }
        let reply = await session.ReadNextFrameAsync(defaultTimeout)
        Assert.NotNull(reply)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal(2, doc.RootElement.GetProperty("id").GetInt32())
            Assert.True(doc.RootElement.TryGetProperty("result", out let result), doc.RootElement.GetRawText())
            Assert.Equal(17L, result.GetProperty("rows")[0][0].GetInt64())
        }
        let followUp = await session.SendRpcRequestAsync(
            3, "db.query", BuildJsonObject(("sql", "SELECT sum(value) FROM writes;")), defaultTimeout
        )
        using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](followUp))
        Assert.Equal(23L, doc.RootElement.GetProperty("result").GetProperty("rows")[0][0].GetInt64())
        let exit = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exit.ExitCode)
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

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func QueuedTimedQuery_TimesOutOnSemaphoreWithoutDisruptingActiveQuery(mode S11RuntimeMode) Task {
        using let dbTemp = TestTempDirectory("s11-queued-timeout")
        let dbPath = dbTemp.ChildPath("queued.db")

        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 17, 0, 0, 0, TimeSpan.Zero))
        using let session = S11ProcessSession.Start(
            fixture.GetClockHookInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbPath},
            clock
        )
        Assert.True(session.ClockServer!!.WaitForClientConnected(TimeSpan.FromSeconds(15)))

        // Start Q1 (60 s deadline) and wait until it is executing inside native SQLite.
        let cteParams =
            "{\"sql\":\"WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 50000000) SELECT sum(x) FROM cnt\",\"timeoutMs\":60000}"
        await session.WriteRpcRequestAsync(1, "db.query", cteParams, defaultTimeout)
        let _ = await session.WaitForStderrLineAsync("TEST_HOOK_QUERY_EXECUTING=1", defaultTimeout)

        // Queue Q2 (2 s deadline) behind Q1, then sync with ping(id=3).
        await session.WriteRpcRequestAsync(2, "db.query", "{\"sql\":\"SELECT 1;\",\"timeoutMs\":2000}", defaultTimeout)
        await session.WriteRpcRequestAsync(3, "ping", nil, defaultTimeout)

        let pong3 = await session.ReadNextFrameAsync(defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](pong3!!))
            Assert.Equal(3, doc.RootElement.GetProperty("id").GetInt32())
        }

        // Advance clock by 2 s: Q2 must time out promptly on dbGate WITHOUT interrupting Q1!
        clock.Advance(TimeSpan.FromSeconds(2))
        let q2Reply = await session.ReadNextFrameAsync(defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](q2Reply!!))
            Assert.Equal(2, doc.RootElement.GetProperty("id").GetInt32())
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.SqliteInterruptedCode, err.GetProperty("code").GetInt32())
            Assert.True(err.GetProperty("data").GetProperty("interrupted").GetBoolean())
        }

        // Confirm Q1 is still running (ping id=4 replies ahead of Q1).
        await session.WriteRpcRequestAsync(4, "ping", nil, defaultTimeout)
        let pong4 = await session.ReadNextFrameAsync(defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](pong4!!))
            Assert.Equal(4, doc.RootElement.GetProperty("id").GetInt32())
        }

        // Advance clock past Q1's 60 s deadline -> Q1 interrupts natively and connection stays healthy.
        clock.Advance(TimeSpan.FromSeconds(60))
        let q1Reply = await session.ReadNextFrameAsync(defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](q1Reply!!))
            Assert.Equal(1, doc.RootElement.GetProperty("id").GetInt32())
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.SqliteInterruptedCode, err.GetProperty("code").GetInt32())
            Assert.Contains("SQLite Error 9", err.GetProperty("message").GetString() ?? "", StringComparison.Ordinal)
        }

        let afterReply = await session.SendRpcRequestAsync(5, "db.query", BuildJsonObject(("sql", "SELECT 123 AS ok;")), defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](afterReply))
            Assert.Equal(123L, doc.RootElement.GetProperty("result").GetProperty("rows")[0][0].GetInt64())
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func BrokenStdoutMidQuery_CancelsActiveSqliteQueryAndExitsPromptly(mode S11RuntimeMode) Task {
        using let dbTemp = TestTempDirectory("s11-broken-stdout")
        let dbPath = dbTemp.ChildPath("broken.db")

        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 17, 0, 0, 0, TimeSpan.Zero))
        using let session = S11ProcessSession.Start(
            fixture.GetClockHookInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbPath},
            clock
        )
        Assert.True(session.ClockServer!!.WaitForClientConnected(TimeSpan.FromSeconds(15)))

        let cteParams =
            "{\"sql\":\"WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 50000000) SELECT sum(x) FROM cnt\",\"timeoutMs\":60000}"
        await session.WriteRpcRequestAsync(1, "db.query", cteParams, defaultTimeout)
        let _ = await session.WaitForStderrLineAsync("TEST_HOOK_QUERY_EXECUTING=1", defaultTimeout)

        // Break stdout mid-query and trigger a writer write via ping; child must cancel SQLite and exit promptly with code 1.
        let wallWatch = Stopwatch.StartNew()
        session.CloseStdoutReadEnd()
        try {
            await session.WriteRpcRequestAsync(2, "ping", nil, TimeSpan.FromSeconds(5))
        } catch (Exception) { }

        let exitSummary = await session.WaitForExitOnlyAsync(TimeSpan.FromSeconds(10))
        wallWatch.Stop()
        Assert.Equal(1, exitSummary.ExitCode)
        Assert.True(
            wallWatch.Elapsed < TimeSpan.FromSeconds(8),
            "Broken stdout mid-query took too long to cancel and exit on $mode: ${wallWatch.Elapsed}."
        )
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func ProtocolErrorMidQuery_CancelsActiveAndQueuedSqliteQueriesAndExitsPromptly(mode S11RuntimeMode) Task {
        using let dbTemp = TestTempDirectory("s11-proto-abort")
        let dbPath = dbTemp.ChildPath("proto-abort.db")

        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 17, 0, 0, 0, TimeSpan.Zero))
        using let session = S11ProcessSession.Start(
            fixture.GetClockHookInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbPath},
            clock
        )
        Assert.True(session.ClockServer!!.WaitForClientConnected(TimeSpan.FromSeconds(15)))

        let setupReply = await session.SendRpcRequestAsync(
            1,
            "db.exec",
            BuildJsonObject(("sql", "CREATE TABLE abort_check (marker TEXT);")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](setupReply))
            Assert.True(doc.RootElement.TryGetProperty("result", out _))
        }

        // Launch an unbounded infinite recursive query with a 1-day timeout, queue a db.exec behind it
        // (regression: db.exec must not block frame ingestion on dbGate), and queue another timed query.
        let infiniteParams =
            "{\"sql\":\"WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt) SELECT sum(x) FROM cnt\",\"timeoutMs\":86400000}"
        await session.WriteRpcRequestAsync(2, "db.query", infiniteParams, defaultTimeout)
        let _ = await session.WaitForStderrLineAsync("TEST_HOOK_QUERY_EXECUTING=2", defaultTimeout)
        await session.WriteRpcRequestAsync(
            3,
            "db.exec",
            BuildJsonObject(("sql", "INSERT INTO abort_check (marker) VALUES ('must-not-run');")),
            defaultTimeout
        )
        await session.WriteRpcRequestAsync(4, "db.query", "{\"sql\":\"SELECT 1;\",\"timeoutMs\":86400000}", defaultTimeout)

        // Inject a fatal malformed framing header: server must still ingest the header immediately,
        // cancel the active 1-day query, purge the queued db.exec and timed query, and exit with code 2.
        let wallWatch = Stopwatch.StartNew()
        await session.WriteRawBytesAsync(Encoding.ASCII.GetBytes("MalformedHeaderWithoutColon\r\n\r\n"), TimeSpan.FromSeconds(5))

        let exitSummary = await session.WaitForExitOnlyAsync(TimeSpan.FromSeconds(10))
        wallWatch.Stop()
        Assert.Equal(2, exitSummary.ExitCode)
        Assert.Contains("PROTOCOL_ERROR=", exitSummary.StderrText, StringComparison.Ordinal)
        Assert.True(
            wallWatch.Elapsed < TimeSpan.FromSeconds(8),
            "Fatal protocol error mid-query took too long to cancel and exit on $mode: ${wallWatch.Elapsed}."
        )

        // Verify the queued db.exec was aborted and never executed against the database.
        using let verifyHost = SqliteDatabaseHost()
        let _ = verifyHost.Open(dbPath)
        let pending = verifyHost.BeginQuery(
            "SELECT count(*) FROM abort_check;",
            Array.Empty[DbParameterBinding](),
            0L,
            TimeProvider.System,
            CancellationToken.None
        )
        let rowsJson = await verifyHost.ExecuteQueryToJsonUtf8Async(pending, 4096, nil)
        using let verifyDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](rowsJson))
        Assert.Equal(0L, verifyDoc.RootElement.GetProperty("rows")[0][0].GetInt64())
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func PipelinedDbOperations_PreserveStrictFifoAdmissionOrder(mode S11RuntimeMode) Task {
        using let dbTemp = TestTempDirectory("s11-fifo")
        let dbPath = dbTemp.ChildPath("fifo.db")

        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            Array.Empty[string](),
            nil
        )

        // Pipeline db.open -> db.exec (CREATE) -> db.exec (INSERT) -> db.query (timed) without waiting between frames.
        await session.WriteRpcRequestAsync(1, "db.open", BuildJsonObject(("path", dbPath)), defaultTimeout)
        await session.WriteRpcRequestAsync(2, "db.exec", BuildJsonObject(("sql", "CREATE TABLE seq (n INTEGER);")), defaultTimeout)
        await session.WriteRpcRequestAsync(3, "db.exec", BuildJsonObject(("sql", "INSERT INTO seq VALUES (1), (2), (3);")), defaultTimeout)
        await session.WriteRpcRequestAsync(4, "db.query", "{\"sql\":\"SELECT sum(n) FROM seq;\",\"timeoutMs\":5000}", defaultTimeout)

        for expectedId in 1 ... 5 {
            let reply = await session.ReadNextFrameAsync(defaultTimeout)
            Assert.NotNull(reply)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal(expectedId, doc.RootElement.GetProperty("id").GetInt32())
            Assert.True(doc.RootElement.TryGetProperty("result", out let res))
            if expectedId == 4 {
                Assert.Equal(6L, res.GetProperty("rows")[0][0].GetInt64())
            }
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func TimedQueryAdmissionCap_RejectsExcessWithoutBlockingFramingOrPing(mode S11RuntimeMode) Task {
        using let dbTemp = TestTempDirectory("s11-db-cap")
        let dbPath = dbTemp.ChildPath("cap.db")

        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 17, 0, 0, 0, TimeSpan.Zero))
        using let session = S11ProcessSession.Start(
            fixture.GetClockHookInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbPath},
            clock
        )
        Assert.True(session.ClockServer!!.WaitForClientConnected(TimeSpan.FromSeconds(15)))

        let cap = JsonRpcServer.DefaultMaxPendingDbOperations
        let infiniteParams =
            "{\"sql\":\"WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt) SELECT sum(x) FROM cnt\",\"timeoutMs\":60000}"

        // 1. Occupy slot 1 with an active long-running timed query.
        await session.WriteRpcRequestAsync(1, "db.query", infiniteParams, defaultTimeout)
        let _ = await session.WaitForStderrLineAsync("TEST_HOOK_QUERY_EXECUTING=1", defaultTimeout)

        // 2. Fill remaining cap - 1 slots with queued timed queries.
        var nextId = 2
        for _ in 1 ... cap {
            await session.WriteRpcRequestAsync(nextId, "db.query", "{\"sql\":\"SELECT 1;\",\"timeoutMs\":30000}", defaultTimeout)
            nextId += 1
        }

        // 3. Send 5 excess timed queries with large SQL comments plus a ping immediately after.
        let bigComment = String('a', 16384)
        let excessSql = "SELECT 1 /* $bigComment */;"
        let excessParams = "{\"sql\":\"$excessSql\",\"timeoutMs\":60000}"
        let firstExcessId = nextId
        for _ in 0 ... 5 {
            await session.WriteRpcRequestAsync(nextId, "db.query", excessParams, defaultTimeout)
            nextId += 1
        }
        let pingId = nextId
        await session.WriteRpcRequestAsync(pingId, "ping", nil, defaultTimeout)

        // 4. All 5 excess queries must reject immediately with ServerBusyCode and ping must respond without blocking.
        for i in 0 ... 5 {
            let reply = await session.ReadNextFrameAsync(defaultTimeout)
            Assert.NotNull(reply)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal(firstExcessId + i, doc.RootElement.GetProperty("id").GetInt32())
            Assert.False(doc.RootElement.TryGetProperty("result", out _))
            Assert.Equal(JsonRpcServer.ServerBusyCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }
        let pongReply = await session.ReadNextFrameAsync(defaultTimeout)
        Assert.NotNull(pongReply)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](pongReply!!))
            Assert.Equal(pingId, doc.RootElement.GetProperty("id").GetInt32())
            Assert.True(doc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
        }

        // 5. Advance clock past 60s deadline so all active + queued timed queries interrupt and free their slots.
        clock.Advance(TimeSpan.FromSeconds(65))
        var interruptedCount = 0
        while interruptedCount < cap {
            let reply = await session.ReadNextFrameAsync(defaultTimeout)
            Assert.NotNull(reply)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal(JsonRpcServer.SqliteInterruptedCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
            interruptedCount += 1
        }

        // 6. Once slots are released, subsequent DB work executes cleanly.
        let recoveryReply = await session.SendRpcRequestAsync(
            999,
            "db.query",
            BuildJsonObject(("sql", "SELECT 77 AS recovered;")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](recoveryReply))
            Assert.Equal(77L, doc.RootElement.GetProperty("result").GetProperty("rows")[0][0].GetInt64())
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Fact
    public async func DbWorkQueue_DrainsInOrderAndWakesParkedWorker() Task {
        using let queue = DbWorkQueue(3)
        let parameters = Array.Empty[DbParameterBinding]()
        using let first = DbWorkItem(DbWorkKind.Query, "1", "", "SELECT 1;", parameters, 0L, 1024, true)
        using let expired = DbWorkItem(DbWorkKind.Query, "2", "", "SELECT 2;", parameters, 30_000L, 1024, true)
        using let third = DbWorkItem(DbWorkKind.Query, "3", "", "SELECT 3;", parameters, 0L, 1024, true)
        using let last = DbWorkItem(DbWorkKind.Query, "4", "", "SELECT 4;", parameters, 0L, 1024, true)
        let ct = CancellationToken.None
        let timeout = TimeSpan.FromSeconds(5)

        for item in []DbWorkItem{first, expired, third} {
            Assert.True(queue.TryReserveSlot(false, out _))
            Assert.True(queue.EnqueueReserved(item))
        }
        Assert.True(queue.TryClaimQueuedForTimeout(expired))
        queue.ReleaseSlot(false)
        Assert.Same(first, await queue.DequeueAsync(ct).WaitAsync(timeout))
        queue.ReleaseSlot(false)
        Assert.Same(third, await queue.DequeueAsync(ct).WaitAsync(timeout))
        queue.ReleaseSlot(false)

        let parked = queue.DequeueAsync(ct)
        Assert.False(parked.IsCompleted)
        Assert.True(queue.TryReserveSlot(false, out _))
        Assert.True(queue.EnqueueReserved(last))
        Assert.Same(last, await parked.WaitAsync(timeout))
        queue.ReleaseSlot(false)

        let idle = queue.DequeueAsync(ct)
        Assert.False(idle.IsCompleted)
        queue.CompleteClean()
        Assert.Null(await idle.WaitAsync(timeout))
    }

    @Fact
    public async func StalledStdout_FatalProtocolErrorAbortsWriteWhileCleanEofDrainsReplies() Task {
        using let dbTemp = TestTempDirectory("s11-stalled-stdout")
        let dbPath = dbTemp.ChildPath("stalled.db")
        using let host = SqliteDatabaseHost()
        let _ = host.Open(dbPath)

        // Validate maxPendingDbOperations constructor bound.
        using let dummyIn = MemoryStream()
        using let dummyOut = MemoryStream()
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> {
            let _ = JsonRpcServer(dummyIn, dummyOut, TimeProvider.System, host, false, ContentLengthFramer.MaxBodyBytes, 0)
        })

        // Part A: Fatal framing error must abort an active stdout WriteAsync immediately without draining queued replies.
        let abortPipe = Pipe()
        using let blockingOut = BlockingCancellableOutputStream()
        using let abortServer = JsonRpcServer(abortPipe.Reader.AsStream(), blockingOut, TimeProvider.System, host)
        let abortRunTask = abortServer.RunAsync(CancellationToken.None)

        let ping1 = ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}"))
        let ping2 = ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}"))
        let badHeader = Encoding.ASCII.GetBytes("MalformedHeaderWithoutColon\r\n\r\n")

        let _ = await abortPipe.Writer.WriteAsync(ReadOnlyMemory[uint8](ping1))
        let _ = await abortPipe.Writer.FlushAsync()
        let _ = await blockingOut.FirstWriteEntered.Task.WaitAsync(TimeSpan.FromSeconds(5))

        // Queue a second reply while writer is stalled on ping 1, then inject a fatal framing error.
        let _ = await abortPipe.Writer.WriteAsync(ReadOnlyMemory[uint8](ping2))
        let _ = await abortPipe.Writer.WriteAsync(ReadOnlyMemory[uint8](badHeader))
        let _ = await abortPipe.Writer.FlushAsync()

        let abortExit = await abortRunTask.WaitAsync(TimeSpan.FromSeconds(5))
        await abortPipe.Writer.CompleteAsync()
        Assert.Equal(2, abortExit)
        Assert.True(blockingOut.WasCancelled, "Expected fatal framing error to cancel the stalled stdout WriteAsync.")
        Assert.Equal(1, blockingOut.WriteAttempts)

        // Part B: Clean stdin EOF must NOT abort stdout writes and must drain all replies completely.
        let eofPipe = Pipe()
        using let delayedOut = DelayedDrainOutputStream()
        using let eofServer = JsonRpcServer(eofPipe.Reader.AsStream(), delayedOut, TimeProvider.System, host)
        let eofRunTask = eofServer.RunAsync(CancellationToken.None)

        let f1 = ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":10,\"method\":\"db.exec\",\"params\":{\"sql\":\"CREATE TABLE drain_t (x INTEGER); INSERT INTO drain_t VALUES (42);\"}}"))
        let f2 = ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":11,\"method\":\"db.query\",\"params\":{\"sql\":\"SELECT x FROM drain_t;\"}}"))
        let f3 = ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":12,\"method\":\"ping\"}"))
        let _ = await eofPipe.Writer.WriteAsync(ReadOnlyMemory[uint8](f1))
        let _ = await eofPipe.Writer.WriteAsync(ReadOnlyMemory[uint8](f2))
        let _ = await eofPipe.Writer.WriteAsync(ReadOnlyMemory[uint8](f3))
        let _ = await eofPipe.Writer.FlushAsync()
        await eofPipe.Writer.CompleteAsync()

        let _ = await delayedOut.FirstWriteEntered.Task.WaitAsync(TimeSpan.FromSeconds(5))
        delayedOut.ReleaseWrites()

        let eofExit = await eofRunTask.WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(0, eofExit)

        let drainedIds = List[int32]()
        var seq = ReadOnlySequence[uint8](delayedOut.ToArray())
        while seq.Length > 0L {
            let outcome = ContentLengthFramer.TryReadFrame(seq)
            Assert.Equal(FrameReadStatus.FrameReady, outcome.Status)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](outcome.Payload!!))
            drainedIds.Add(doc.RootElement.GetProperty("id").GetInt32())
            seq = outcome.Remaining
        }
        Assert.Equal(3, drainedIds.Count)
        Assert.Contains(10, drainedIds)
        Assert.Contains(11, drainedIds)
        Assert.Contains(12, drainedIds)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func StalledStdout_ReaderAndDbRepliesShareByteBudget(dbReplyFirst bool) Task {
        using let dbTemp = TestTempDirectory("s11-queued-bytes")
        using let host = SqliteDatabaseHost()
        let _ = host.Open(dbTemp.ChildPath("queued-bytes.db"))
        let pipe = Pipe()
        using let input = pipe.Reader.AsStream()
        using let output = BlockingCancellableOutputStream()
        using let shutdown = CancellationTokenSource()
        using let server = JsonRpcServer(input, output, TimeProvider.System, host, false, 64 * 1024, 32, 48 * 1024)
        let timeout = TimeSpan.FromSeconds(5)
        let run = server.RunAsync(shutdown.Token)

        let dbFrame = ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"db.query\",\"params\":{\"sql\":\"SELECT hex(zeroblob(10000));\"}}"
        ))
        let scalar = String('x', 20000)
        let yamlFrame = ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes(
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"yaml.parse\",\"params\":{\"yaml\":\"$scalar\"}}"
        ))
        let first = if dbReplyFirst { dbFrame } else { yamlFrame }
        let next = if dbReplyFirst { yamlFrame } else { dbFrame }
        try {
            let _ = await pipe.Writer.WriteAsync(ReadOnlyMemory[uint8](first))
            let _ = await output.FirstWriteEntered.Task.WaitAsync(timeout)

            // Either producer can fill the budget after the other has a write in progress.
            let _ = await pipe.Writer.WriteAsync(ReadOnlyMemory[uint8](next))
            let _ = await pipe.Writer.WriteAsync(ReadOnlyMemory[uint8](next))
            Assert.Equal(1, await run.WaitAsync(timeout))
            Assert.True(output.WasCancelled)
            Assert.Equal(1, output.WriteAttempts)
        } finally {
            shutdown.Cancel()
            await pipe.Writer.CompleteAsync()
            let _ = await run.WaitAsync(timeout)
        }
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit, false)
    @InlineData(S11RuntimeMode.NativeAot, false)
    @InlineData(S11RuntimeMode.Jit, true)
    @InlineData(S11RuntimeMode.NativeAot, true)
    public async func StalledOsStdoutPipe_FatalFramingOrOverloadCancelsDbPromptly(mode S11RuntimeMode, overflow bool) Task {
        using let dbTemp = TestTempDirectory("s11-stalled-os-stdout")
        let dbPath = dbTemp.ChildPath("stalled-os.db")

        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 17, 0, 0, 0, TimeSpan.Zero))
        using let session = S11ProcessSession.Start(
            fixture.GetClockHookInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbPath},
            clock
        )
        Assert.True(session.ClockServer!!.WaitForClientConnected(TimeSpan.FromSeconds(15)))

        // Wait for the writer to take the 1 MB reply, then stop reading so it cannot finish.
        await session.WriteRpcRequestAsync(1, "db.query", BuildJsonObject(("sql", "SELECT hex(zeroblob(500000));")), defaultTimeout)
        await session.WaitForStdoutBytesAsync(defaultTimeout)
        let infiniteParams =
            "{\"sql\":\"WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt) SELECT sum(x) FROM cnt\",\"timeoutMs\":86400000}"
        await session.WriteRpcRequestAsync(2, "db.query", infiniteParams, defaultTimeout)
        let _ = await session.WaitForStderrLineAsync("TEST_HOOK_QUERY_EXECUTING=2", defaultTimeout)
        await session.WriteRpcRequestAsync(3, "db.exec", BuildJsonObject(("sql", "SELECT 1;")), defaultTimeout)

        // Fill all 256 queued slots; the next header causes either framing failure or reply overload.
        let ping = ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"ping\"}"))
        using let batch = MemoryStream()
        let count = if overflow { 257 } else { 256 }
        for i in 0 ... count {
            batch.Write(ping, 0, ping.Length)
        }
        let malformed = Encoding.ASCII.GetBytes("MalformedHeaderWithoutColon\r\n\r\n")
        batch.Write(malformed, 0, malformed.Length)
        let wallWatch = Stopwatch.StartNew()
        await session.WriteRawBytesAsync(batch.ToArray(), TimeSpan.FromSeconds(5))

        let exitSummary = await session.WaitForExitOnlyAsync(TimeSpan.FromSeconds(10))
        wallWatch.Stop()
        if overflow {
            Assert.Equal(1, exitSummary.ExitCode)
            Assert.Contains("WRITER_ERROR=Outbound reply queue limit", exitSummary.StderrText, StringComparison.Ordinal)
        } else {
            Assert.Equal(2, exitSummary.ExitCode)
            Assert.Contains("PROTOCOL_ERROR=", exitSummary.StderrText, StringComparison.Ordinal)
        }
        Assert.True(
            wallWatch.Elapsed < TimeSpan.FromSeconds(8),
            "Stalled OS stdout took too long to abort on $mode: ${wallWatch.Elapsed}."
        )
    }

    @Fact
    public async func StdinIOException_InterruptsActiveQueryAndSurfacesOriginalFailure() Task {
        using let host = SqliteDatabaseHost()
        let _ = host.Open(":memory:")
        let stdin = Pipe()
        using let stdout = MemoryStream()
        using let server = JsonRpcServer(stdin.Reader.AsStream(), stdout, TimeProvider.System, host)
        let limit = TimeSpan.FromSeconds(5)
        using let cleanup = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let run = server.RunAsync(cleanup.Token)
        let query = ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"db.query\",\"params\":{\"sql\":\"WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt) SELECT sum(x) FROM cnt\"}}"
        ))
        let _ = await stdin.Writer.WriteAsync(ReadOnlyMemory[uint8](query), cleanup.Token)

        // SELECT 1 completes synchronously until the recursive query takes the connection gate.
        let parameters = Array.Empty[DbParameterBinding]()
        let started = Stopwatch.StartNew()
        using let probeCancellation = CancellationTokenSource.CreateLinkedTokenSource(cleanup.Token)
        var probe = host.ExecAsync("SELECT 1;", parameters, probeCancellation.Token)
        while probe.IsCompleted && started.Elapsed < limit {
            let _ = await probe
            await Task.Delay(10)
            probe = host.ExecAsync("SELECT 1;", parameters, probeCancellation.Token)
        }
        Assert.False(probe.IsCompleted, "The recursive query did not acquire the database gate.")
        probeCancellation.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](async () -> {
            let _ = await probe.WaitAsync(limit)
        })

        let failure = IOException("Simulated input failure.")
        await stdin.Writer.CompleteAsync(failure)
        let completed = await Task.WhenAny(run, Task.Delay(limit))
        Assert.Same(run, completed)
        let actual = await Assert.ThrowsAsync[IOException](async () -> {
            let _ = await run
        })
        Assert.Same(failure, actual)
        let recovery = host.ExecAsync("SELECT 1;", parameters, cleanup.Token)
        let recovered = await Task.WhenAny(recovery, Task.Delay(limit))
        Assert.Same(recovery, recovered)
        let _ = await recovery
    }

    @Fact
    public async func PendingDbQuery_DisposeWithoutExecutionLeavesDatabaseUsable() Task {
        let host = SqliteDatabaseHost()
        let limit = TimeSpan.FromSeconds(5)
        try {
            let _ = host.Open(":memory:")
            let parameters = Array.Empty[DbParameterBinding]()
            let abandoned = host.BeginQuery("SELECT 1;", parameters, 60_000L, TimeProvider.System, CancellationToken.None)
            abandoned.Dispose()

            let nextQuery = host.BeginQuery("SELECT 7;", parameters, 0L, TimeProvider.System, CancellationToken.None)
            let reply = await host.ExecuteQueryToJsonUtf8Async(nextQuery, 1024, nil).WaitAsync(limit)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply))
            Assert.Equal(7L, doc.RootElement.GetProperty("rows")[0][0].GetInt64())
        } finally {
            await Task.Run(() -> host.Dispose()).WaitAsync(limit)
        }
    }

    @Fact
    public async func ExecCancellationAfterHandleBinding_DoesNotAffectNextGateHolder() Task {
        using let dbTemp = TestTempDirectory("s11-exec-binding-cancel")
        using let host = SqliteDatabaseHost()
        using let cancel = CancellationTokenSource()
        let parameters = Array.Empty[DbParameterBinding]()
        let timeout = TimeSpan.FromSeconds(5)
        let _ = host.Open(dbTemp.ChildPath("exec-binding-cancel.db"))
        let _ = host.Exec("CREATE TABLE writes (x INTEGER);", parameters)

        let bound = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let nextQueued = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let first = Task.Run(async () -> await host.ExecAsync(
            "INSERT INTO writes VALUES (1);",
            parameters,
            cancel.Token,
            () -> {
                let _ = bound.TrySetResult(true)
                let _ = nextQueued.Task.WaitAsync(timeout).GetAwaiter().GetResult()
                cancel.Cancel()
            }
        ))
        let _ = await bound.Task.WaitAsync(timeout)
        let next = host.BeginQuery(
            "SELECT count(*) FROM writes;", parameters, 0L, TimeProvider.System, CancellationToken.None
        )
        let queued = host.ExecuteQueryToJsonUtf8Async(next, 1024, nil)
        let _ = nextQueued.TrySetResult(true)

        let error = await Assert.ThrowsAsync[SqliteOperationException](async () -> {
            let _ = await first.WaitAsync(timeout)
        })
        Assert.True(error.Interrupted)
        Assert.Contains("before execution", error.Message, StringComparison.Ordinal)
        let result = await queued.WaitAsync(timeout)
        using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](result))
        Assert.Equal(0L, doc.RootElement.GetProperty("rows")[0][0].GetInt64())
    }

    @Fact
    public async func QueryCancellationAfterStartCallback_DoesNotAffectNextGateHolder() Task {
        using let host = SqliteDatabaseHost()
        using let cancel = CancellationTokenSource()
        let timeout = TimeSpan.FromSeconds(5)
        let parameters = Array.Empty[DbParameterBinding]()
        let _ = host.Open(":memory:")
        let starting = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let nextQueued = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let pending = host.BeginQuery("SELECT 1;", parameters, 0L, TimeProvider.System, cancel.Token)
        let first = Task.Run(async () -> await host.ExecuteQueryToJsonUtf8Async(
            pending,
            1024,
            () -> {
                let _ = starting.TrySetResult(true)
                let _ = nextQueued.Task.WaitAsync(timeout).GetAwaiter().GetResult()
                cancel.Cancel()
            }
        ))
        let _ = await starting.Task.WaitAsync(timeout)
        let next = host.BeginQuery("SELECT 7;", parameters, 0L, TimeProvider.System, CancellationToken.None)
        let queued = host.ExecuteQueryToJsonUtf8Async(next, 1024, nil)
        let _ = nextQueued.TrySetResult(true)

        let error = await Assert.ThrowsAsync[SqliteOperationException](async () -> {
            let _ = await first.WaitAsync(timeout)
        })
        Assert.True(error.Interrupted)
        Assert.Equal(SqliteDatabaseHost.SqliteInterruptCode, error.SqliteErrorCode)
        Assert.Contains("before execution", error.Message, StringComparison.Ordinal)
        let result = await queued.WaitAsync(timeout)
        using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](result))
        Assert.Equal(7L, doc.RootElement.GetProperty("rows")[0][0].GetInt64())
    }

    @Fact
    public async func SqliteDatabaseHost_ExecAsync_CancelsActiveRecursiveStatementAndUnblocksDispose() Task {
        using let dbTemp = TestTempDirectory("s11-exec-cancel")
        let dbPath = dbTemp.ChildPath("exec-cancel.db")

        let host = SqliteDatabaseHost()
        try {
            let _ = host.Open(dbPath)
            let infiniteSql = "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt) SELECT count(*) FROM cnt;"

            // 1. Caller cancellation interrupts an active infinite recursive db.exec promptly.
            using let started1 = ManualResetEventSlim(false)
            using let cts1 = CancellationTokenSource()
            let execTask1 = Task.Run(async () -> await host.ExecAsync(
                infiniteSql,
                Array.Empty[DbParameterBinding](),
                cts1.Token,
                () -> started1.Set()
            ))
            Assert.True(started1.Wait(TimeSpan.FromSeconds(5)), "First db.exec did not enter execution.")
            await Task.Delay(25)

            let sw1 = Stopwatch.StartNew()
            cts1.Cancel()
            let ex1 = await Assert.ThrowsAsync[SqliteOperationException](async () -> {
                let _ = await execTask1.WaitAsync(TimeSpan.FromSeconds(5))
            })
            sw1.Stop()
            Assert.True(ex1.Interrupted, "Expected cancelled db.exec to report Interrupted=true.")
            Assert.Equal(SqliteDatabaseHost.SqliteInterruptCode, ex1.SqliteErrorCode)
            Assert.True(sw1.Elapsed < TimeSpan.FromSeconds(4), "db.exec cancellation took too long: ${sw1.Elapsed}.")

            // Connection must remain healthy after interrupted db.exec.
            let okRes = await host.ExecAsync(
                "CREATE TABLE ok (x INTEGER); INSERT INTO ok VALUES (1);",
                Array.Empty[DbParameterBinding](),
                CancellationToken.None
            )
            Assert.Equal(1, okRes.AffectedRows)

            // 2. Host Dispose() interrupts an active db.exec with CancellationToken.None without deadlocking on dbGate.
            using let started2 = ManualResetEventSlim(false)
            let execTask2 = Task.Run(async () -> await host.ExecAsync(
                infiniteSql,
                Array.Empty[DbParameterBinding](),
                CancellationToken.None,
                () -> started2.Set()
            ))
            Assert.True(started2.Wait(TimeSpan.FromSeconds(5)), "Second db.exec did not enter execution.")
            await Task.Delay(25)

            let sw2 = Stopwatch.StartNew()
            let disposeTask = Task.Run(() -> host.Dispose())
            await disposeTask.WaitAsync(TimeSpan.FromSeconds(5))
            let ex2 = await Assert.ThrowsAsync[SqliteOperationException](async () -> {
                let _ = await execTask2.WaitAsync(TimeSpan.FromSeconds(5))
            })
            sw2.Stop()
            Assert.True(ex2.Interrupted, "Expected Dispose()-aborted db.exec to report Interrupted=true.")
            Assert.True(sw2.Elapsed < TimeSpan.FromSeconds(4), "Host Dispose() during active db.exec took too long: ${sw2.Elapsed}.")
        } finally {
            host.Dispose()
        }
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func OversizedQueryBatch_DoesNotCommitTrailingTransaction(mode S11RuntimeMode) Task {
        using let dbTemp = TestTempDirectory("s11-budget-rollback")
        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbTemp.ChildPath("budget-rollback.db")},
            nil
        )
        let _ = await session.SendRpcRequestAsync(
            1, "db.exec", BuildJsonObject(("sql", "CREATE TABLE writes (x INTEGER);")), defaultTimeout
        )
        let sql = "BEGIN; INSERT INTO writes VALUES (1); SELECT zeroblob(200000000); COMMIT;"
        let failed = await session.SendRpcRequestAsync(2, "db.query", BuildJsonObject(("sql", sql)), defaultTimeout)
        using let failedDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](failed))
        let error = failedDoc.RootElement.GetProperty("error")
        Assert.Equal(JsonRpcServer.InternalErrorCode, error.GetProperty("code").GetInt32())
        Assert.Contains("budget", error.GetProperty("message").GetString() ?? "", StringComparison.OrdinalIgnoreCase)

        let checked = await session.SendRpcRequestAsync(
            3,
            "db.query",
            BuildJsonObject(("sql", "BEGIN; SELECT count(*) FROM writes; COMMIT;")),
            defaultTimeout
        )
        using let checkedDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](checked))
        Assert.Equal(0L, checkedDoc.RootElement.GetProperty("result").GetProperty("rows")[0][0].GetInt64())
        let summary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, summary.ExitCode)
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func MultiStatementBatches_SurfaceTrailingErrorsAndRollbackDanglingTransactions(mode S11RuntimeMode) Task {
        using let dbTemp = TestTempDirectory("s11-multistmt")
        let dbPath = dbTemp.ChildPath("multistmt.db")

        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbPath},
            nil
        )

        let ddl = "CREATE TABLE parents (id INTEGER PRIMARY KEY); " +
                  "CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parents(id)); " +
                  "INSERT INTO parents VALUES (1);"
        let _ = await session.SendRpcRequestAsync(1, "db.exec", BuildJsonObject(("sql", ddl)), defaultTimeout)

        // 1. db.exec batch with RETURNING followed by failing FK statement must surface the FK error!
        let execFail = await session.SendRpcRequestAsync(
            2,
            "db.exec",
            BuildJsonObject(("sql", "INSERT INTO parents VALUES (2) RETURNING id; INSERT INTO children VALUES (10, 999);")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](execFail))
            Assert.False(doc.RootElement.TryGetProperty("result", out _))
            Assert.Equal(19, doc.RootElement.GetProperty("error").GetProperty("data").GetProperty("sqliteErrorCode").GetInt32())
        }

        // 2. db.query batch with SELECT 1 followed by failing FK statement must surface the FK error!
        let queryFail = await session.SendRpcRequestAsync(
            3,
            "db.query",
            BuildJsonObject(("sql", "SELECT 1 AS ok; INSERT INTO children VALUES (11, 999);")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](queryFail))
            Assert.False(doc.RootElement.TryGetProperty("result", out _))
            Assert.Equal(19, doc.RootElement.GetProperty("error").GetProperty("data").GetProperty("sqliteErrorCode").GetInt32())
        }

        // 3. Failed BEGIN batch must roll back cleanly so connection does not remain stuck in an open transaction.
        let txFail = await session.SendRpcRequestAsync(
            4,
            "db.exec",
            BuildJsonObject(("sql", "BEGIN; INSERT INTO parents VALUES (3); INSERT INTO children VALUES (12, 999); COMMIT;")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](txFail))
            Assert.Equal(19, doc.RootElement.GetProperty("error").GetProperty("data").GetProperty("sqliteErrorCode").GetInt32())
        }

        // Parent id=3 must have been rolled back, and a fresh BEGIN; COMMIT; must succeed.
        let checkParents = await session.SendRpcRequestAsync(
            5,
            "db.query",
            BuildJsonObject(("sql", "SELECT count(*) FROM parents WHERE id = 3;")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](checkParents))
            Assert.Equal(0L, doc.RootElement.GetProperty("result").GetProperty("rows")[0][0].GetInt64())
        }

        let cleanTx = await session.SendRpcRequestAsync(6, "db.exec", BuildJsonObject(("sql", "BEGIN; COMMIT;")), defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](cleanTx))
            Assert.True(doc.RootElement.TryGetProperty("result", out _))
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Fact
    public async func ConnectionGenerationFencing_RejectsStaleQueuedQueryAgainstReplacementDb() Task {
        using let dbTemp = TestTempDirectory("s11-gen-fence")
        let dbA = dbTemp.ChildPath("a.db")
        let dbB = dbTemp.ChildPath("b.db")

        using let host = SqliteDatabaseHost()
        let _ = host.Open(dbA)
        let _ = host.Exec("CREATE TABLE src (name TEXT); INSERT INTO src VALUES ('db-a');", Array.Empty[DbParameterBinding]())

        // Admit query against DB A (capturing generation A).
        let stalePending = host.BeginQuery(
            "SELECT name FROM src;",
            Array.Empty[DbParameterBinding](),
            0L,
            TimeProvider.System,
            CancellationToken.None
        )

        // Replace active connection with DB B before stalePending executes.
        let _ = host.Open(dbB)
        let _ = host.Exec("CREATE TABLE src (name TEXT); INSERT INTO src VALUES ('db-b');", Array.Empty[DbParameterBinding]())

        let ex = await Assert.ThrowsAsync[InvalidOperationException](async () -> {
            let _ = await host.ExecuteQueryToJsonUtf8Async(stalePending, 65536, nil)
        })
        Assert.Contains("changed or closed", ex.Message, StringComparison.OrdinalIgnoreCase)
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func StreamingOutputBudget_RejectsOversizedQueryAndStaysHealthy(mode S11RuntimeMode) Task {
        using let dbTemp = TestTempDirectory("s11-budget")
        let dbPath = dbTemp.ChildPath("budget.db")

        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbPath},
            nil
        )

        // 1. Multi-row response exceeding 16 MiB (40 rows * 600 KiB hex string = 24 MiB).
        let manyRowsSql = "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM r WHERE n < 40) SELECT hex(zeroblob(300000)) FROM r;"
        let manyReply = await session.SendRpcRequestAsync(1, "db.query", BuildJsonObject(("sql", manyRowsSql)), defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](manyReply))
            Assert.False(doc.RootElement.TryGetProperty("result", out _))
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.InternalErrorCode, err.GetProperty("code").GetInt32())
            Assert.Contains("budget", err.GetProperty("message").GetString() ?? "", StringComparison.OrdinalIgnoreCase)
        }

        // 2. Single 13 MiB BLOB whose base64 encoding exceeds 16 MiB (~17.3 MiB).
        let bigBlobReply = await session.SendRpcRequestAsync(
            2,
            "db.query",
            BuildJsonObject(("sql", "SELECT zeroblob(13000000);")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](bigBlobReply))
            Assert.False(doc.RootElement.TryGetProperty("result", out _))
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.InternalErrorCode, err.GetProperty("code").GetInt32())
            Assert.Contains("budget", err.GetProperty("message").GetString() ?? "", StringComparison.OrdinalIgnoreCase)
        }

        // 3. Huge 200 MB zeroblob must be rejected immediately via sqlite3_column_bytes without materializing 200 MB.
        let hugeBlobReply = await session.SendRpcRequestAsync(
            3,
            "db.query",
            BuildJsonObject(("sql", "SELECT zeroblob(200000000);")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](hugeBlobReply))
            Assert.False(doc.RootElement.TryGetProperty("result", out _))
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.InternalErrorCode, err.GetProperty("code").GetInt32())
            Assert.Contains("budget", err.GetProperty("message").GetString() ?? "", StringComparison.OrdinalIgnoreCase)
        }

        // 4. 3 MB of control bytes (char(1)) that expand 6x to 18 MB under JSON escaping must be rejected cleanly.
        let escapedTextReply = await session.SendRpcRequestAsync(
            4,
            "db.query",
            BuildJsonObject(("sql", "SELECT replace(hex(zeroblob(1500000)), '0', char(1));")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](escapedTextReply))
            Assert.False(doc.RootElement.TryGetProperty("result", out _))
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.InternalErrorCode, err.GetProperty("code").GetInt32())
            Assert.Contains("budget", err.GetProperty("message").GetString() ?? "", StringComparison.OrdinalIgnoreCase)
        }

        // 5. Connection stays healthy on subsequent query and valid small BLOBs & escaped text still encode accurately.
        let okReply = await session.SendRpcRequestAsync(
            5,
            "db.query",
            BuildJsonObject(("sql", "SELECT 1 AS ok, X'DEADBEEF' AS b, char(1) || 'a\"b\\c' || char(10) || 'd' AS esc;")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](okReply))
            let row = doc.RootElement.GetProperty("result").GetProperty("rows")[0]
            Assert.Equal(1L, row[0].GetInt64())
            Assert.Equal("3q2+7w==", row[1].GetString())
            Assert.Equal("\u0001a\"b\\c\nd", row[2].GetString())
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Fact
    public async func StreamingOutputBudget_EscapedControlText3MB_RejectedWithoutAllocating18MB() Task {
        using let dbTemp = TestTempDirectory("s11-escaped-text-alloc")
        let dbPath = dbTemp.ChildPath("escaped-text.db")

        using let host = SqliteDatabaseHost()
        let _ = host.Open(dbPath)
        let warmup = host.BeginQuery("SELECT 1;", Array.Empty[DbParameterBinding](), 0L, TimeProvider.System, CancellationToken.None)
        let _ = await host.ExecuteQueryToJsonUtf8Async(warmup, ContentLengthFramer.MaxBodyBytes, nil)

        // 3 MB of 0x01 control bytes expands 6x to 18 MB when JSON-escaped; must reject BEFORE allocating 18 MB.
        let beforeBytes = GC.GetAllocatedBytesForCurrentThread()
        let pending = host.BeginQuery(
            "SELECT replace(hex(zeroblob(1500000)), '0', char(1));",
            Array.Empty[DbParameterBinding](),
            0L,
            TimeProvider.System,
            CancellationToken.None
        )
        let ex = await Assert.ThrowsAsync[ResponseSizeLimitExceededException](async () -> {
            let _ = await host.ExecuteQueryToJsonUtf8Async(pending, ContentLengthFramer.MaxBodyBytes, nil)
        })
        let allocatedBytes = GC.GetAllocatedBytesForCurrentThread() - beforeBytes

        Assert.Contains("budget", ex.Message, StringComparison.OrdinalIgnoreCase)
        Assert.True(
            allocatedBytes < 2L * 1024L * 1024L,
            "SELECT replace(hex(zeroblob(1500000)), '0', char(1)) allocated $allocatedBytes bytes instead of rejecting before JSON expansion."
        )

        // Column name with control chars (raw UTF-8 = 64 bytes < 256, JSON-escaped = 384 bytes > 256) must also reject before writing.
        let ctrlColName = String(char(1), 64)
        let colPending = host.BeginQuery(
            "SELECT 1 AS \"$ctrlColName\";",
            Array.Empty[DbParameterBinding](),
            0L,
            TimeProvider.System,
            CancellationToken.None
        )
        let colEx = await Assert.ThrowsAsync[ResponseSizeLimitExceededException](async () -> {
            let _ = await host.ExecuteQueryToJsonUtf8Async(colPending, 256, nil)
        })
        Assert.Contains("budget", colEx.Message, StringComparison.OrdinalIgnoreCase)

        // Verify valid boundary text containing all ASCII control/special chars + Unicode scalars serializes accurately within budget.
        let sampleSb = StringBuilder()
        for cp in 1 ... 128 {
            let _ = sampleSb.Append(char(cp))
        }
        let _ = sampleSb.Append("\u0080\u009F\u00E9\u2028\u2029\uFFFD")
        let _ = sampleSb.Append(char.ConvertFromUtf32(0x1F680))
        let sampleText = sampleSb.ToString()
        let samplePending = host.BeginQuery(
            "SELECT $$s AS sample;",
            []DbParameterBinding{DbParameterBinding("$$s", 3, 0L, 0.0, sampleText)},
            0L,
            TimeProvider.System,
            CancellationToken.None
        )
        let sampleJson = await host.ExecuteQueryToJsonUtf8Async(samplePending, 4096, nil)
        using let sampleDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](sampleJson))
        Assert.Equal(sampleText, sampleDoc.RootElement.GetProperty("rows")[0][0].GetString())
    }

    @Fact
    public async func StreamingOutputBudget_HugeZeroblob200MB_RejectedWithoutAllocatingManagedArray() Task {
        using let dbTemp = TestTempDirectory("s11-zeroblob-alloc")
        let dbPath = dbTemp.ChildPath("zeroblob.db")

        using let host = SqliteDatabaseHost()
        let _ = host.Open(dbPath)
        // Warm up once before measuring thread-local allocations.
        let warmup = host.BeginQuery("SELECT 1;", Array.Empty[DbParameterBinding](), 0L, TimeProvider.System, CancellationToken.None)
        let _ = await host.ExecuteQueryToJsonUtf8Async(warmup, ContentLengthFramer.MaxBodyBytes, nil)

        let beforeBytes = GC.GetAllocatedBytesForCurrentThread()
        let pending = host.BeginQuery(
            "SELECT zeroblob(200000000);",
            Array.Empty[DbParameterBinding](),
            0L,
            TimeProvider.System,
            CancellationToken.None
        )
        let ex = await Assert.ThrowsAsync[ResponseSizeLimitExceededException](async () -> {
            let _ = await host.ExecuteQueryToJsonUtf8Async(pending, ContentLengthFramer.MaxBodyBytes, nil)
        })
        let allocatedBytes = GC.GetAllocatedBytesForCurrentThread() - beforeBytes

        Assert.Contains("budget", ex.Message, StringComparison.OrdinalIgnoreCase)
        Assert.True(
            allocatedBytes < 2L * 1024L * 1024L,
            "SELECT zeroblob(200000000) allocated $allocatedBytes bytes instead of rejecting before materialization."
        )
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func OutboundFrameBodySizeCap_HugeStringIdNear16MiB_ReturnsBoundedErrorAndStaysAlive(mode S11RuntimeMode) Task {
        // Construct a valid inbound ping request near 16 MiB whose long string ID cannot fit in a bounded response/fallback.
        let prefix = "{\"jsonrpc\":\"2.0\",\"id\":\""
        let suffix = "\",\"method\":\"ping\"}"
        let hugeIdLen = ContentLengthFramer.MaxBodyBytes - prefix.Length - suffix.Length - 16
        let hugeIdPing = prefix + String('x', hugeIdLen) + suffix
        Assert.True(Encoding.UTF8.GetByteCount(hugeIdPing) <= ContentLengthFramer.MaxBodyBytes)

        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            Array.Empty[string](),
            nil
        )

        let reply = await session.SendRawPayloadAsync(hugeIdPing, TimeSpan.FromSeconds(60))
        Assert.True(reply.Length <= ContentLengthFramer.MaxBodyBytes)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply))
            Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("id").ValueKind)
            Assert.False(doc.RootElement.TryGetProperty("result", out _))
            Assert.Equal(JsonRpcServer.InvalidRequestCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }

        // Server must stay alive and serve subsequent requests cleanly.
        let okReply = await session.SendRpcRequestAsync(7, "ping", nil, defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](okReply))
            Assert.Equal(7, doc.RootElement.GetProperty("id").GetInt32())
            Assert.True(doc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Fact
    public async func SmallMaxOutboundBodyBytes_HugeStringIdAndOversizedReplies_StayBoundedWithoutTerminating() Task {
        using let dbTemp = TestTempDirectory("s11-small-cap")
        let dbPath = dbTemp.ChildPath("small-cap.db")
        using let host = SqliteDatabaseHost()
        let _ = host.Open(dbPath)

        using let dummyIn = MemoryStream()
        using let dummyOut = MemoryStream()
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> {
            let _ = JsonRpcServer(dummyIn, dummyOut, TimeProvider.System, host, false, JsonRpcServer.MinOutboundBodyBytes - 1)
        })

        let cap int32 = 256
        let hugeId = String('i', 400)
        let hugeMethod = String('m', 400)
        let frames = [][]uint8{
            ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"$hugeId\",\"method\":\"ping\"}")),
            ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"id-fit-1\",\"method\":\"db.query\",\"params\":{\"sql\":\"SELECT hex(zeroblob(300));\"}}")),
            ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":5,\"method\":\"$hugeMethod\"}")),
            ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":42,\"method\":\"ping\"}"))
        }

        using let inputMs = MemoryStream()
        for f in frames {
            inputMs.Write(f, 0, f.Length)
        }
        inputMs.Position = 0L

        using let outputMs = MemoryStream()
        using let server = JsonRpcServer(inputMs, outputMs, TimeProvider.System, host, false, cap)
        let exitCode = await server.RunAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(0, exitCode)

        let replies = Dictionary[string, JsonElement]()
        var seq = ReadOnlySequence[uint8](outputMs.ToArray())
        while seq.Length > 0L {
            let outcome = ContentLengthFramer.TryReadFrame(seq)
            Assert.Equal(FrameReadStatus.FrameReady, outcome.Status)
            let body = outcome.Payload!!
            Assert.True(body.Length <= cap, "Every outbound reply (${body.Length} bytes) must respect configured maxOutboundBodyBytes ($cap).")
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](body))
            let response = doc.RootElement
            replies.Add(response.GetProperty("id").GetRawText(), response.Clone())
            seq = outcome.Remaining
        }

        Assert.Equal(4, replies.Count)

        // 1. Huge string id rejected with bounded -32600 and id: null.
        Assert.Equal(JsonRpcServer.InvalidRequestCode, replies["null"].GetProperty("error").GetProperty("code").GetInt32())

        // 2. Oversized query result with admitted id returns bounded -32603 preserving id.
        Assert.Equal(JsonRpcServer.InternalErrorCode, replies["\"id-fit-1\""].GetProperty("error").GetProperty("code").GetInt32())

        // 3. Oversized error reply (huge method name) falls back to bounded -32603 preserving id.
        Assert.Equal(JsonRpcServer.InternalErrorCode, replies["5"].GetProperty("error").GetProperty("code").GetInt32())

        // 4. Subsequent normal ping succeeds cleanly on the same connection.
        Assert.True(replies["42"].GetProperty("result").GetProperty("pong").GetBoolean())
    }

    @Fact
    public func YamlPlainScalar_PreservesContinuationIndicatorsAndSiblingNodes() {
        let parsed = YamlNodeReader.Parse(
            "description: first\n  - second\n\n  ? third # comment\nsteps:\n  - start\n    ? continue\n  - finish\n"
        )
        let entries = parsed.Root.Entries!!
        Assert.Equal("first - second\n? third", entries[0].Value.Value)
        let steps = entries[1].Value.Items!!
        Assert.Equal(2, steps.Count)
        Assert.Equal("start ? continue", steps[0].Value)
        Assert.Equal("finish", steps[1].Value)
    }

    @Fact
    public async func YamlReplyBudget_RejectsOversizeAndStillAcceptsFittingReply() Task {
        let yaml = "[one, two, three, four, five, six, seven, eight, nine, ten, eleven, twelve]"
        let fittingScalar = String('x', 85)
        let compact = BuildJsonObject(("yaml", yaml))
        let escaped = BuildJsonObject(("yaml", "\"" + String('\t', 75).Replace("\t", "\\t") + "\""))
        let fitting = BuildJsonObject(("yaml", fittingScalar))
        using let input = MemoryStream()
        let requests = []string{compact, escaped, fitting}
        for i in 0 ... requests.Length {
            let frame = ContentLengthFramer.EncodeFrame(Encoding.UTF8.GetBytes(
                "{\"jsonrpc\":\"2.0\",\"id\":$i,\"method\":\"yaml.parse\",\"params\":${requests[i]}}"
            ))
            input.Write(frame, 0, frame.Length)
        }
        input.Position = 0L

        using let host = SqliteDatabaseHost()
        using let output = MemoryStream()
        let cap = 256
        using let server = JsonRpcServer(input, output, TimeProvider.System, host, false, cap)
        let exit = await server.RunAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(0, exit)

        var remaining = ReadOnlySequence[uint8](output.ToArray())
        for i in 0 ... 2 {
            let error = ContentLengthFramer.TryReadFrame(remaining)
            Assert.Equal(FrameReadStatus.FrameReady, error.Status)
            Assert.True(error.Payload!!.Length <= cap)
            using let failure = JsonDocument.Parse(ReadOnlyMemory[uint8](error.Payload!!))
            Assert.Equal(i, failure.RootElement.GetProperty("id").GetInt32())
            let rpcError = failure.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.InternalErrorCode, rpcError.GetProperty("code").GetInt32())
            Assert.Contains("YAML response exceeds maximum frame size", rpcError.GetProperty("message").GetString() ?? "", StringComparison.Ordinal)
            remaining = error.Remaining
        }

        let success = ContentLengthFramer.TryReadFrame(remaining)
        Assert.Equal(FrameReadStatus.FrameReady, success.Status)
        Assert.True(success.Payload!!.Length <= cap)
        using let reply = JsonDocument.Parse(ReadOnlyMemory[uint8](success.Payload!!))
        Assert.Equal(2, reply.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(fittingScalar, reply.RootElement.GetProperty("result").GetProperty("root").GetProperty("value").GetString())
        Assert.Equal(0L, success.Remaining.Length)
    }

    @Fact
    public func YamlNodeReader_RejectsTooManyFlowItemsAndOversizedUtf8Scalars() {
        let items = StringBuilder("[")
        for i in 0 ... 33_000 {
            let _ = items.Append("x,")
        }
        let yaml = items.Append("x]").ToString()
        let nodes = Assert.Throws[YamlParseException](() -> { let _ = YamlNodeReader.Parse(yaml) })
        Assert.Contains("node record limit", nodes.Message, StringComparison.Ordinal)

        let oversizedScalar = String('\u0800', 350_000)
        let bytes = Assert.Throws[YamlParseException](() -> { let _ = YamlNodeReader.Parse(oversizedScalar) })
        Assert.Contains("scalar exceeds maximum byte size", bytes.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func SqliteNumericAndParameterValidation_EnforcesExactInt64FiniteRealsAndInvalidParams(
        mode S11RuntimeMode
    ) Task {
        using let dbTemp = TestTempDirectory("s11-params")
        let dbPath = dbTemp.ChildPath("params.db")

        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbPath},
            nil
        )

        let invalidParamCases = [](string, string){
            // Integer literal outside signed Int64 range (2^63)
            ("db.query", "{\"sql\":\"SELECT $$1;\",\"parameters\":[9223372036854775808]}"),
            // Non-finite IEEE-754 float literal (1e999 -> Infinity)
            ("db.query", "{\"sql\":\"SELECT $$1;\",\"parameters\":[1e999]}"),
            // Empty parameter name
            ("db.query", "{\"sql\":\"SELECT 1;\",\"parameters\":{\"\":1}}"),
            // Prefix-only parameter name
            ("db.query", "{\"sql\":\"SELECT 1;\",\"parameters\":{\"$$\":1}}"),
            // Colliding prefix-normalized parameter names ($a vs @a)
            ("db.query", "{\"sql\":\"SELECT $$a;\",\"parameters\":{\"$$a\":1,\"@a\":2}}"),
            // Missing required parameter on sync db.query
            ("db.query", "{\"sql\":\"SELECT $$missing;\",\"parameters\":{}}"),
            // Missing required parameter on timed db.query worker path
            ("db.query", "{\"sql\":\"SELECT $$missing;\",\"parameters\":{},\"timeoutMs\":5000}"),
            // Missing required parameter on db.exec
            ("db.exec", "{\"sql\":\"SELECT $$missing;\",\"parameters\":{}}")
        }

        var id = 1
        for entry in invalidParamCases {
            let (method, paramsJson) = entry
            let reply = await session.SendRpcRequestAsync(id, method, paramsJson, defaultTimeout)
            id += 1
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply))
            Assert.False(doc.RootElement.TryGetProperty("result", out _))
            Assert.Equal(JsonRpcServer.InvalidParamsCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }

        // Non-finite SQLite REAL output (Infinity) must fail cleanly without crashing the server.
        let infReply = await session.SendRpcRequestAsync(
            id,
            "db.query",
            BuildJsonObject(("sql", "SELECT 1e308 * 10.0 AS inf;")),
            defaultTimeout
        )
        id += 1
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](infReply))
            Assert.False(doc.RootElement.TryGetProperty("result", out _))
            Assert.Contains("non-finite", doc.RootElement.GetProperty("error").GetProperty("message").GetString() ?? "", StringComparison.OrdinalIgnoreCase)
        }

        // Server remains healthy afterwards.
        let okReply = await session.SendRpcRequestAsync(id, "db.query", BuildJsonObject(("sql", "SELECT 42;")), defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](okReply))
            Assert.Equal(42L, doc.RootElement.GetProperty("result").GetProperty("rows")[0][0].GetInt64())
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func JsonRpcNotification_DispatchesMethodWithoutEmittingReply(mode S11RuntimeMode) Task {
        using let dbTemp = TestTempDirectory("s11-notify")
        let dbPath = dbTemp.ChildPath("notify.db")

        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            []string{"--db", dbPath},
            nil
        )

        let _ = await session.SendRpcRequestAsync(1, "db.exec", BuildJsonObject(("sql", "CREATE TABLE notes (msg TEXT);")), defaultTimeout)

        // Send a valid JSON-RPC notification (no 'id'): must execute the INSERT AND emit NO reply frame!
        await session.WriteRpcNotificationAsync(
            "db.exec",
            BuildJsonObject(("sql", "INSERT INTO notes (msg) VALUES ('from-notification');")),
            defaultTimeout
        )

        // Follow with id=2 query: the very next frame on stdout must be id=2 containing the inserted row.
        let reply = await session.SendRpcRequestAsync(2, "db.query", BuildJsonObject(("sql", "SELECT msg FROM notes;")), defaultTimeout)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply))
            Assert.Equal(2, doc.RootElement.GetProperty("id").GetInt32())
            let rows = doc.RootElement.GetProperty("result").GetProperty("rows")
            Assert.Equal(1, rows.GetArrayLength())
            Assert.Equal("from-notification", rows[0][0].GetString())
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func YamlDocumentStart_RejectsInlineBlockCollectionsAndPreservesSupportedNodes(mode S11RuntimeMode) Task {
        using let session = S11ProcessSession.Start(fixture.GetReleaseInvocation(mode), fixture.RepoRoot, Array.Empty[string](), nil)
        var reqId = 1
        let rejected = [](string, int32){
            ("--- key: !custom value\n", 1),
            ("# header\n--- \"key\": &a value\n", 2),
            ("--- : value\n", 1),
            ("--- - !custom item\n", 1),
            ("--- &a - item\n", 1),
            ("--- ? key\n", 1)
        }
        for entry in rejected {
            let (yaml, expectedLine) = entry
            let reply = await session.SendRpcRequestAsync(reqId, "yaml.parse", BuildJsonObject(("yaml", yaml)), defaultTimeout)
            reqId += 1
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply))
            Assert.False(doc.RootElement.TryGetProperty("result", out _), "Unsupported inline block node must be rejected: '$yaml'")
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.YamlParseErrorCode, err.GetProperty("code").GetInt32())
            Assert.Equal(expectedLine, err.GetProperty("data").GetProperty("line").GetInt32())
        }

        let supported = [](string, string, string, string, string){
            ("--- !custom x\n", "scalar", "tags", "tag", "!custom"),
            ("--- &a x\n", "scalar", "anchors", "anchor", "a"),
            ("--- *a\n", "alias", "aliases", "alias", "a"),
            ("--- [a]\n", "sequence", "", "", ""),
            ("--- {a: b}\n", "mapping", "", "", ""),
            ("--- {a: !custom b}\n", "mapping", "tags", "tag", "!custom"),
            ("--- \"a: b\"\n", "scalar", "", "", ""),
            ("---\na: !custom b\n", "mapping", "tags", "tag", "!custom")
        }
        for entry in supported {
            let (yaml, kind, features, featureKind, featureName) = entry
            let reply = await session.SendRpcRequestAsync(reqId, "yaml.parse", BuildJsonObject(("yaml", yaml)), defaultTimeout)
            reqId += 1
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply))
            let res = doc.RootElement.GetProperty("result")
            Assert.Equal(kind, res.GetProperty("root").GetProperty("kind").GetString())
            Assert.Equal(features != "", res.GetProperty("hasDisallowedFeatures").GetBoolean())
            if features != "" {
                let detected = res.GetProperty(features)
                Assert.Equal(1, detected.GetArrayLength())
                AssertFeature(detected[0], featureKind, featureName, if yaml.StartsWith("---\n", StringComparison.Ordinal) { 2 } else { 1 })
            }
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Theory
    @InlineData(S11RuntimeMode.Jit)
    @InlineData(S11RuntimeMode.NativeAot)
    public async func YamlAdversarialRegressions_DeepNestingFlowPairsFencesEscapesAndWhitespace(
        mode S11RuntimeMode
    ) Task {
        using let session = S11ProcessSession.Start(
            fixture.GetReleaseInvocation(mode),
            fixture.RepoRoot,
            Array.Empty[string](),
            nil
        )

        // Fix #11: Flow mapping pairs inside flow sequences must parse as mapping nodes & detect tags/anchors/aliases.
        let flowPairReply = await session.SendRpcRequestAsync(
            1,
            "yaml.parse",
            BuildJsonObject(("yaml", "items: [key: !tag val, key2: &anchored text, \"q:k\": *anchored]\n")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](flowPairReply))
            let res = doc.RootElement.GetProperty("result")
            Assert.True(res.GetProperty("hasDisallowedFeatures").GetBoolean())
            AssertFeature(res.GetProperty("tags")[0], "tag", "!tag", 1)
            AssertFeature(res.GetProperty("anchors")[0], "anchor", "anchored", 1)
            AssertFeature(res.GetProperty("aliases")[0], "alias", "anchored", 1)
            let seqItems = res.GetProperty("root").GetProperty("entries")[0].GetProperty("value").GetProperty("items")
            Assert.Equal(3, seqItems.GetArrayLength())
            Assert.Equal("mapping", seqItems[0].GetProperty("kind").GetString())
            Assert.Equal("key", seqItems[0].GetProperty("entries")[0].GetProperty("key").GetString())
            Assert.Equal("val", seqItems[0].GetProperty("entries")[0].GetProperty("value").GetProperty("value").GetString())
            Assert.Equal("mapping", seqItems[1].GetProperty("kind").GetString())
            Assert.Equal("mapping", seqItems[2].GetProperty("kind").GetString())
            Assert.Equal("q:k", seqItems[2].GetProperty("entries")[0].GetProperty("key").GetString())
            Assert.Equal("alias", seqItems[2].GetProperty("entries")[0].GetProperty("value").GetProperty("kind").GetString())
        }

        // Fix #12: Closing '---' with inline second-document content must fail in single-document mode.
        let badFenceReply = await session.SendRpcRequestAsync(
            2,
            "yaml.parse",
            BuildJsonObject(("yaml", "---\na: 1\n--- &second 42\n")),
            defaultTimeout
        )
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](badFenceReply))
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.YamlParseErrorCode, err.GetProperty("code").GetInt32())
            Assert.Equal(3, err.GetProperty("data").GetProperty("line").GetInt32())
        }

        // Fix #14: Depth-60 nested YAML mapping must serialize cleanly via SpikeS11JsonContext (MaxDepth = 512).
        let deepSb = StringBuilder()
        for level in 0 ... 60 {
            let _ = deepSb.Append(' ', level * 2)
            let _ = deepSb.AppendLine("k$level:")
        }
        let _ = deepSb.Append(' ', 60 * 2)
        let _ = deepSb.AppendLine("leaf: ok")
        let deepReply = await session.SendRpcRequestAsync(3, "yaml.parse", BuildJsonObject(("yaml", deepSb.ToString())), defaultTimeout)
        {
            let parseOpts = JsonDocumentOptions{ MaxDepth: 512 }
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](deepReply), parseOpts)
            Assert.True(doc.RootElement.TryGetProperty("result", out _))
        }

        // Fix #15: Reject lone surrogates (\uD800, \uDFFF) and out-of-range/overflowing escapes (\U00110000, \U80000000).
        let badEscapes = []string{
            "a: \"\\uD800\"\n",
            "a: \"\\uDFFF\"\n",
            "a: \"\\U00110000\"\n",
            "a: \"\\U80000000\"\n"
        }
        var reqId = 4
        for badEsc in badEscapes {
            let escReply = await session.SendRpcRequestAsync(reqId, "yaml.parse", BuildJsonObject(("yaml", badEsc)), defaultTimeout)
            reqId += 1
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](escReply))
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.YamlParseErrorCode, err.GetProperty("code").GetInt32())
            Assert.Equal(1, err.GetProperty("data").GetProperty("line").GetInt32())
        }

        // Fix #16: Block scalar without trailing newline at EOF preserves absence of trailing newline.
        let eofNoNlReply = await session.SendRpcRequestAsync(reqId, "yaml.parse", BuildJsonObject(("yaml", "a: |\n  hello")), defaultTimeout)
        reqId += 1
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](eofNoNlReply))
            let val = doc.RootElement.GetProperty("result").GetProperty("root").GetProperty("entries")[0].GetProperty("value").GetProperty("value").GetString()
            Assert.Equal("hello", val)
        }

        // Fix #17: Standalone block scalar header with explicit indent uses enclosing block indent (`k:\n  |2\n  value\n`).
        let standaloneHeaderReply = await session.SendRpcRequestAsync(reqId, "yaml.parse", BuildJsonObject(("yaml", "k:\n  |2\n  value\n")), defaultTimeout)
        reqId += 1
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](standaloneHeaderReply))
            let val = doc.RootElement.GetProperty("result").GetProperty("root").GetProperty("entries")[0].GetProperty("value").GetProperty("value").GetString()
            Assert.Equal("value\n", val)
        }

        // Fix #18: Property-only sequence entry (`- &a\n- *a\n`) produces two sibling items, not a nested child sequence.
        let propSeqReply = await session.SendRpcRequestAsync(reqId, "yaml.parse", BuildJsonObject(("yaml", "- &a\n- *a\n")), defaultTimeout)
        reqId += 1
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](propSeqReply))
            let res = doc.RootElement.GetProperty("result")
            let items = res.GetProperty("root").GetProperty("items")
            Assert.Equal(2, items.GetArrayLength())
            Assert.Equal("scalar", items[0].GetProperty("kind").GetString())
            Assert.Equal("a", items[0].GetProperty("anchor").GetString())
            Assert.Equal("alias", items[1].GetProperty("kind").GetString())
            Assert.Equal("a", items[1].GetProperty("aliasName").GetString())
            AssertFeature(res.GetProperty("anchors")[0], "anchor", "a", 1)
            AssertFeature(res.GetProperty("aliases")[0], "alias", "a", 2)
        }

        // Fix #19: Apostrophe inside flow plain scalar (`[don't, stop]`, `[rock 'n roll, stop]`) AND preserved intra-line whitespace (`{my  key: a, my key: b}`).
        let flowQuoteWsReply = await session.SendRpcRequestAsync(
            reqId,
            "yaml.parse",
            BuildJsonObject((
                "yaml",
                "words: [don't, stop]\n" +
                "items: [rock 'n roll, stop]\n" +
                "multi: [\n  rock\n  'n roll,\n  'quoted ] ok',\n  k: 'val ] ok',\n  !tag \"tagged ] ok\"\n]\n" +
                "keys: {my  key: a, my key: b}\n"
            )),
            defaultTimeout
        )
        reqId += 1
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](flowQuoteWsReply))
            let res = doc.RootElement.GetProperty("result")
            Assert.True(res.GetProperty("hasDisallowedFeatures").GetBoolean())
            AssertFeature(res.GetProperty("tags")[0], "tag", "!tag", 8)

            let rootEntries = res.GetProperty("root").GetProperty("entries")
            let wordItems = rootEntries[0].GetProperty("value").GetProperty("items")
            Assert.Equal("don't", wordItems[0].GetProperty("value").GetString())
            Assert.Equal("stop", wordItems[1].GetProperty("value").GetString())

            let rockItems = rootEntries[1].GetProperty("value").GetProperty("items")
            Assert.Equal(2, rockItems.GetArrayLength())
            Assert.Equal("rock 'n roll", rockItems[0].GetProperty("value").GetString())
            Assert.Equal("stop", rockItems[1].GetProperty("value").GetString())

            let multiItems = rootEntries[2].GetProperty("value").GetProperty("items")
            Assert.Equal(4, multiItems.GetArrayLength())
            Assert.Equal("rock 'n roll", multiItems[0].GetProperty("value").GetString())
            Assert.Equal("quoted ] ok", multiItems[1].GetProperty("value").GetString())
            Assert.Equal("mapping", multiItems[2].GetProperty("kind").GetString())
            Assert.Equal("val ] ok", multiItems[2].GetProperty("entries")[0].GetProperty("value").GetProperty("value").GetString())
            Assert.Equal("tagged ] ok", multiItems[3].GetProperty("value").GetString())

            let keyEntries = rootEntries[3].GetProperty("value").GetProperty("entries")
            Assert.Equal("my  key", keyEntries[0].GetProperty("key").GetString())
            Assert.Equal("my key", keyEntries[1].GetProperty("key").GetString())
        }

        // Fix #20: Reject unsupported explicit mapping keys (`? ...`) in block and flow forms instead of silently parsing as feature-free plain text.
        let explicitKeyCases = [](string, int32){
            ("? !custom key\n: value\n", 1),
            ("a: 1\n? !custom key\n: value\n", 2),
            ("- ? !custom key\n  : value\n", 1),
            ("map: { ? !custom key : value }\n", 1),
            ("seq: [ ? !custom key : value ]\n", 1)
        }
        for entry in explicitKeyCases {
            let (explicitYaml, expectedLine) = entry
            let expReply = await session.SendRpcRequestAsync(reqId, "yaml.parse", BuildJsonObject(("yaml", explicitYaml)), defaultTimeout)
            reqId += 1
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](expReply))
            Assert.False(doc.RootElement.TryGetProperty("result", out _), "Explicit mapping key must be rejected: '$explicitYaml'")
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.YamlParseErrorCode, err.GetProperty("code").GetInt32())
            Assert.Equal(expectedLine, err.GetProperty("data").GetProperty("line").GetInt32())
            Assert.Contains("Explicit mapping key", err.GetProperty("message").GetString() ?? "", StringComparison.Ordinal)
        }

        // Valid plain scalars starting with '?' followed by a non-whitespace safe character still parse normally.
        let queryScalarReply = await session.SendRpcRequestAsync(
            reqId,
            "yaml.parse",
            BuildJsonObject(("yaml", "query: ?a=1\nitems: [?a=1, ?b=2]\n")),
            defaultTimeout
        )
        reqId += 1
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](queryScalarReply))
            let entries = doc.RootElement.GetProperty("result").GetProperty("root").GetProperty("entries")
            Assert.Equal("?a=1", entries[0].GetProperty("value").GetProperty("value").GetString())
            let items = entries[1].GetProperty("value").GetProperty("items")
            Assert.Equal("?a=1", items[0].GetProperty("value").GetString())
            Assert.Equal("?b=2", items[1].GetProperty("value").GetString())
        }

        // Fix #21: Require whitespace or EOF after `...` document-end marker (`...#literal` is a plain scalar).
        let docEndLiteralReply = await session.SendRpcRequestAsync(
            reqId,
            "yaml.parse",
            BuildJsonObject(("yaml", "...#literal\n")),
            defaultTimeout
        )
        reqId += 1
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](docEndLiteralReply))
            let res = doc.RootElement.GetProperty("result")
            let root = res.GetProperty("root")
            Assert.Equal("scalar", root.GetProperty("kind").GetString())
            Assert.Equal("plain", root.GetProperty("style").GetString())
            Assert.Equal("...#literal", root.GetProperty("value").GetString())
            Assert.False(root.TryGetProperty("isNull", out _))
        }

        let docEndSeparatedCommentReply = await session.SendRpcRequestAsync(
            reqId,
            "yaml.parse",
            BuildJsonObject(("yaml", "a: 1\n... # end of document\n")),
            defaultTimeout
        )
        reqId += 1
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](docEndSeparatedCommentReply))
            let entries = doc.RootElement.GetProperty("result").GetProperty("root").GetProperty("entries")
            Assert.Equal(1, entries.GetArrayLength())
            Assert.Equal("a", entries[0].GetProperty("key").GetString())
            Assert.Equal("1", entries[0].GetProperty("value").GetProperty("value").GetString())
        }

        // Fix #22: Syntactic quoted mapping-key lookahead without speculative escape decoding (`"C:\path"` in multiline plain scalar).
        let plainWinPathReply = await session.SendRpcRequestAsync(
            reqId,
            "yaml.parse",
            BuildJsonObject(("yaml", "description: first\n  \"C:\\path\"\n")),
            defaultTimeout
        )
        reqId += 1
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](plainWinPathReply))
            let entries = doc.RootElement.GetProperty("result").GetProperty("root").GetProperty("entries")
            Assert.Equal(1, entries.GetArrayLength())
            Assert.Equal("description", entries[0].GetProperty("key").GetString())
            Assert.Equal("first \"C:\\path\"", entries[0].GetProperty("value").GetProperty("value").GetString())
        }

        let badQuotedKeyEscapeReply = await session.SendRpcRequestAsync(
            reqId,
            "yaml.parse",
            BuildJsonObject(("yaml", "\"C:\\path\": value\n")),
            defaultTimeout
        )
        reqId += 1
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](badQuotedKeyEscapeReply))
            let err = doc.RootElement.GetProperty("error")
            Assert.Equal(JsonRpcServer.YamlParseErrorCode, err.GetProperty("code").GetInt32())
            Assert.Equal(1, err.GetProperty("data").GetProperty("line").GetInt32())
        }

        // Fix #23: Trim unescaped trailing spaces/tabs before folding multiline double- and single-quoted scalars while preserving explicit escapes.
        let quotedFoldYaml =
            "d1: \"one  \n  two\"\n" +
            "d2: \"one \t \n  two\"\n" +
            "d3: \"one\\ \n  two\"\n" +
            "d4: \"one\\   \n  two\"\n" +
            "d5: \"one\\t  \n  two\"\n" +
            "d6: \"one  \\\n  two\"\n" +
            "s1: 'one  \n  two'\n" +
            "s2: 'one \t \n  \n  two'\n" +
            "block1: \"a\\\n\n  b\"\n" +
            "block2: \"a\\\n\n\n  b\"\n" +
            "flow: [\"a\\\n\n  b\", \"a\\\n\n\n  b\"]\n"
        let quotedFoldReply = await session.SendRpcRequestAsync(
            reqId,
            "yaml.parse",
            BuildJsonObject(("yaml", quotedFoldYaml)),
            defaultTimeout
        )
        reqId += 1
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](quotedFoldReply))
            let entries = doc.RootElement.GetProperty("result").GetProperty("root").GetProperty("entries")
            Assert.Equal(11, entries.GetArrayLength())
            Assert.Equal("one two", entries[0].GetProperty("value").GetProperty("value").GetString())
            Assert.Equal("one two", entries[1].GetProperty("value").GetProperty("value").GetString())
            Assert.Equal("one  two", entries[2].GetProperty("value").GetProperty("value").GetString())
            Assert.Equal("one  two", entries[3].GetProperty("value").GetProperty("value").GetString())
            Assert.Equal("one\t two", entries[4].GetProperty("value").GetProperty("value").GetString())
            Assert.Equal("one  two", entries[5].GetProperty("value").GetProperty("value").GetString())
            Assert.Equal("one two", entries[6].GetProperty("value").GetProperty("value").GetString())
            Assert.Equal("one\ntwo", entries[7].GetProperty("value").GetProperty("value").GetString())
            Assert.Equal("a\nb", entries[8].GetProperty("value").GetProperty("value").GetString())
            Assert.Equal("a\n\nb", entries[9].GetProperty("value").GetProperty("value").GetString())
            let flow = entries[10].GetProperty("value").GetProperty("items")
            Assert.Equal("a\nb", flow[0].GetProperty("value").GetString())
            Assert.Equal("a\n\nb", flow[1].GetProperty("value").GetString())
        }

        // Fix #24: Support empty mapping keys such as `: !custom value\n` and detect tags/anchors/aliases on their values.
        let emptyKeyTagReply = await session.SendRpcRequestAsync(
            reqId,
            "yaml.parse",
            BuildJsonObject(("yaml", ": !custom value\n")),
            defaultTimeout
        )
        reqId += 1
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](emptyKeyTagReply))
            let res = doc.RootElement.GetProperty("result")
            Assert.True(res.GetProperty("hasDisallowedFeatures").GetBoolean())
            Assert.Equal(1, res.GetProperty("tags").GetArrayLength())
            AssertFeature(res.GetProperty("tags")[0], "tag", "!custom", 1)
            let root = res.GetProperty("root")
            Assert.Equal("mapping", root.GetProperty("kind").GetString())
            let entries = root.GetProperty("entries")
            Assert.Equal(1, entries.GetArrayLength())
            Assert.Equal("", entries[0].GetProperty("key").GetString())
            Assert.Equal("value", entries[0].GetProperty("value").GetProperty("value").GetString())
            Assert.Equal("!custom", entries[0].GetProperty("value").GetProperty("tag").GetString())
        }

        let emptyKeyAnchorAliasReply = await session.SendRpcRequestAsync(
            reqId,
            "yaml.parse",
            BuildJsonObject(("yaml", "k: &a 1\n: *a\n")),
            defaultTimeout
        )
        reqId += 1
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](emptyKeyAnchorAliasReply))
            let res = doc.RootElement.GetProperty("result")
            Assert.True(res.GetProperty("hasDisallowedFeatures").GetBoolean())
            AssertFeature(res.GetProperty("anchors")[0], "anchor", "a", 1)
            AssertFeature(res.GetProperty("aliases")[0], "alias", "a", 2)
            let entries = res.GetProperty("root").GetProperty("entries")
            Assert.Equal(2, entries.GetArrayLength())
            Assert.Equal("", entries[1].GetProperty("key").GetString())
            Assert.Equal("alias", entries[1].GetProperty("value").GetProperty("kind").GetString())
            Assert.Equal("a", entries[1].GetProperty("value").GetProperty("aliasName").GetString())
        }

        // Fix #25: Recognize `[` and `{` after `:` in compact flow mappings (`{items:[one]}`) and flow sequence pairs (`[items:[one]]`).
        let compactFlowReply = await session.SendRpcRequestAsync(
            reqId,
            "yaml.parse",
            BuildJsonObject(("yaml", "a: {items:[one]}\nb: [items:[one]]\nc: {items:{nested:[one, two]}}\nd: [items:{nested:[one]}]\n")),
            defaultTimeout
        )
        reqId += 1
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](compactFlowReply))
            let entries = doc.RootElement.GetProperty("result").GetProperty("root").GetProperty("entries")
            Assert.Equal(4, entries.GetArrayLength())

            let aVal = entries[0].GetProperty("value")
            Assert.Equal("mapping", aVal.GetProperty("kind").GetString())
            Assert.Equal("items", aVal.GetProperty("entries")[0].GetProperty("key").GetString())
            Assert.Equal("one", aVal.GetProperty("entries")[0].GetProperty("value").GetProperty("items")[0].GetProperty("value").GetString())

            let bVal = entries[1].GetProperty("value")
            Assert.Equal("sequence", bVal.GetProperty("kind").GetString())
            let bItem = bVal.GetProperty("items")[0]
            Assert.Equal("mapping", bItem.GetProperty("kind").GetString())
            Assert.Equal("items", bItem.GetProperty("entries")[0].GetProperty("key").GetString())
            Assert.Equal("one", bItem.GetProperty("entries")[0].GetProperty("value").GetProperty("items")[0].GetProperty("value").GetString())

            let cNested = entries[2].GetProperty("value").GetProperty("entries")[0].GetProperty("value").GetProperty("entries")[0].GetProperty("value").GetProperty("items")
            Assert.Equal(2, cNested.GetArrayLength())
            Assert.Equal("one", cNested[0].GetProperty("value").GetString())
            Assert.Equal("two", cNested[1].GetProperty("value").GetString())

            let dNested = entries[3].GetProperty("value").GetProperty("items")[0].GetProperty("entries")[0].GetProperty("value").GetProperty("entries")[0].GetProperty("value").GetProperty("items")
            Assert.Equal(1, dNested.GetArrayLength())
            Assert.Equal("one", dNested[0].GetProperty("value").GetString())
        }

        let exitSummary = await session.WaitForCleanExitAsync(defaultTimeout)
        Assert.Equal(0, exitSummary.ExitCode)
    }

    @Fact
    public func YamlNodeReader_LinearMultilineScanning_HandlesTwoThousandLinesPromptly() {
        // Fix #13: Verify linear O(N) scanning for large multiline quoted scalars and flow collections.
        let quotedSb = StringBuilder("text: \"start\n")
        let flowSb = StringBuilder("items: [\n")
        for i in 0 ... 2000 {
            let _ = quotedSb.Append("  line $i\n")
            let _ = flowSb.Append("  item_$i,\n")
        }
        let _ = quotedSb.Append("  end\"\n")
        let _ = flowSb.Append("]\n")

        let sw = Stopwatch.StartNew()
        let qParsed = YamlNodeReader.Parse(quotedSb.ToString())
        let fParsed = YamlNodeReader.Parse(flowSb.ToString())
        sw.Stop()

        Assert.Equal("mapping", qParsed.Root.Kind)
        Assert.Equal(2000, fParsed.Root.Entries!![0].Value.Items!!.Count)
        Assert.True(sw.Elapsed < TimeSpan.FromSeconds(5), "Multiline scanning should be O(N), took ${sw.Elapsed}.")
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

internal class BlockingCancellableOutputStream : Stream {
    private let firstWriteEntered TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private var writeAttempts int32 = 0
    private var wasCancelled int32 = 0

    public prop FirstWriteEntered TaskCompletionSource[bool] -> firstWriteEntered
    public prop WriteAttempts int32 -> Volatile.Read(in writeAttempts)
    public prop WasCancelled bool -> Volatile.Read(in wasCancelled) != 0

    public override prop CanRead bool -> false
    public override prop CanSeek bool -> false
    public override prop CanWrite bool -> true
    public override prop Length int64 -> 0L
    public override prop Position int64 {
        get { return 0L }
        set { throw NotSupportedException() }
    }

    public override func Flush() { }

    public override func FlushAsync(cancellationToken CancellationToken) Task {
        return if cancellationToken.IsCancellationRequested { Task.FromCanceled(cancellationToken) } else { Task.CompletedTask }
    }

    public override func Read(buffer []uint8, offset int32, count int32) int32 {
        throw NotSupportedException()
    }

    public override func Seek(offset int64, origin SeekOrigin) int64 {
        throw NotSupportedException()
    }

    public override func SetLength(value int64) {
        throw NotSupportedException()
    }

    public override func Write(buffer []uint8, offset int32, count int32) {
        throw NotSupportedException()
    }

    public override async func WriteAsync(buffer ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
        let _ = Interlocked.Increment(ref writeAttempts)
        let _ = FirstWriteEntered.TrySetResult(true)
        let waitTcs = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        using let reg = cancellationToken.Register(() -> {
            let _ = Interlocked.Exchange(ref wasCancelled, 1)
            let _ = waitTcs.TrySetCanceled(cancellationToken)
        })
        let _ = await waitTcs.Task
    }
}

internal class DelayedDrainOutputStream : Stream {
    private let gate object = Object()
    private let inner MemoryStream = MemoryStream()
    private let releaseTcs TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let firstWriteEntered TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)

    public prop FirstWriteEntered TaskCompletionSource[bool] -> firstWriteEntered

    public func ReleaseWrites() {
        let _ = releaseTcs.TrySetResult(true)
    }

    public func ToArray() []uint8 {
        lock gate {
            return inner.ToArray()
        }
    }

    public override prop CanRead bool -> false
    public override prop CanSeek bool -> false
    public override prop CanWrite bool -> true
    public override prop Length int64 -> 0L
    public override prop Position int64 {
        get { return 0L }
        set { throw NotSupportedException() }
    }

    public override func Flush() { }

    public override func FlushAsync(cancellationToken CancellationToken) Task {
        return Task.CompletedTask
    }

    public override func Read(buffer []uint8, offset int32, count int32) int32 {
        throw NotSupportedException()
    }

    public override func Seek(offset int64, origin SeekOrigin) int64 {
        throw NotSupportedException()
    }

    public override func SetLength(value int64) {
        throw NotSupportedException()
    }

    public override func Write(buffer []uint8, offset int32, count int32) {
        lock gate {
            inner.Write(buffer, offset, count)
        }
    }

    public override async func WriteAsync(buffer ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
        let _ = FirstWriteEntered.TrySetResult(true)
        let _ = await releaseTcs.Task.WaitAsync(cancellationToken)
        lock gate {
            let bytes = buffer.ToArray()
            inner.Write(bytes, 0, bytes.Length)
        }
    }

    protected override func Dispose(disposing bool) {
        if disposing {
            inner.Dispose()
        }
        base.Dispose(disposing)
    }
}
