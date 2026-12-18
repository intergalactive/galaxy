package Spike.S11.SqliteYaml

import Microsoft.Data.Sqlite
import SQLitePCL
import System
import System.Buffers
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text
import System.Text.Encodings.Web
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public class InvalidRpcParamsException : Exception {
    public init(message string) : base(message) { }
}

public class ResponseSizeLimitExceededException : Exception {
    shared {
        internal func ForYaml(maxBytes int32) ResponseSizeLimitExceededException {
            return ResponseSizeLimitExceededException("YAML response exceeds maximum frame size ($maxBytes bytes).")
        }
    }

    public init(message string) : base(message) { }
}

public class SqliteOperationException : Exception {
    public prop SqliteErrorCode int32
    public prop SqliteExtendedErrorCode int32
    public prop Interrupted bool

    public init(
        message string,
        sqliteErrorCode int32,
        sqliteExtendedErrorCode int32,
        interrupted bool
    ) : base(message) {
        SqliteErrorCode = sqliteErrorCode
        SqliteExtendedErrorCode = sqliteExtendedErrorCode
        Interrupted = interrupted
    }
}

public data class DbParameterBinding(
    Name string,
    Kind int32,
    IntValue int64,
    RealValue float64,
    TextValue string?
)

internal shared class DbParamKind {
    public const Null int32 = 0
    public const Integer int32 = 1
    public const Real int32 = 2
    public const Text int32 = 3
}

public class PendingDbQuery : IDisposable {
    private let gate object = Object()
    private let waitCts CancellationTokenSource
    private let abortRegistration CancellationTokenRegistration
    private var activeHandle sqlite3? = nil
    private var timedOut bool = false
    private var aborted bool = false
    private var finished bool = false
    private var timer ITimer? = nil
    private var disposed int32 = 0

    public prop Sql string
    public prop Parameters []DbParameterBinding
    public prop TimeoutMs int64
    public prop ExpectedGeneration int64
    internal var EnforceExpectedGeneration bool
    internal prop WaitCancellationToken CancellationToken -> waitCts.Token
    internal prop StopRequested bool ->
        Volatile.Read(in timedOut) || Volatile.Read(in aborted) || waitCts.IsCancellationRequested

    public init(
        sql string,
        parameters []DbParameterBinding,
        timeoutMs int64,
        expectedGeneration int64,
        connectionCt CancellationToken,
        hostCt CancellationToken
    ) {
        Sql = sql
        Parameters = parameters
        TimeoutMs = timeoutMs
        ExpectedGeneration = expectedGeneration
        EnforceExpectedGeneration = true
        waitCts = CancellationTokenSource.CreateLinkedTokenSource(connectionCt, hostCt)
        abortRegistration = waitCts.Token.Register(() -> OnWaitTokenCancelled())
    }

    internal func ArmTimer(clock TimeProvider) {
        if TimeoutMs <= 0L {
            return
        }
        let dueTime = TimeSpan.FromMilliseconds(float64(TimeoutMs))
        timer = clock.CreateTimer(
            (_) -> OnDeadlineElapsed(),
            nil,
            dueTime,
            Timeout.InfiniteTimeSpan
        )
    }

    internal func TryBindHandle(handle sqlite3?) bool {
        lock gate {
            if timedOut || aborted || finished {
                return false
            }
            activeHandle = handle
            return true
        }
    }

    internal func TryEnterExecution() bool {
        lock gate {
            return !timedOut && !aborted && !finished
        }
    }

    internal func MarkFinished() {
        lock gate {
            finished = true
            activeHandle = nil
            Monitor.PulseAll(gate)
        }
    }

    internal prop WasTimedOut bool {
        get {
            lock gate {
                return timedOut
            }
        }
    }

    internal prop WasAborted bool {
        get {
            lock gate {
                return aborted
            }
        }
    }

    private func OnDeadlineElapsed() {
        SignalInterrupt(true)
        try {
            waitCts.Cancel()
        } catch (ObjectDisposedException) { }
    }

    private func OnWaitTokenCancelled() {
        // Trigger synchronized sqlite3_interrupt when the connection or host is aborted mid-query.
        SignalInterrupt(false)
    }

    private func SignalInterrupt(isTimeout bool) {
        var shouldStartNudge = false
        lock gate {
            if finished {
                return
            }
            if isTimeout {
                Volatile.Write(ref timedOut, true)
            } else if !timedOut {
                Volatile.Write(ref aborted, true)
            }
            if let h = activeHandle {
                try {
                    raw.sqlite3_interrupt(h)
                } catch (Exception) { }
                shouldStartNudge = true
            }
        }

        if shouldStartNudge {
            // Re-signal sqlite3_interrupt periodically under `gate` until the statement exits,
            // closing the tiny window where the first interrupt arrives right before sqlite3_step enters C code
            // while guaranteeing sqlite3_interrupt never runs after MarkFinished() releases the connection.
            let _ = Task.Run(() -> NudgeInterruptUntilFinished())
        }
    }

    private func NudgeInterruptUntilFinished() {
        lock gate {
            while !finished {
                let _ = Monitor.Wait(gate, 5)
                if finished {
                    return
                }
                if let active = activeHandle {
                    try {
                        raw.sqlite3_interrupt(active)
                    } catch (Exception) { }
                }
            }
        }
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        MarkFinished()
        try {
            timer?.Dispose()
        } catch (Exception) { }
        timer = nil
        try {
            abortRegistration.Dispose()
        } catch (Exception) { }
        try {
            waitCts.Dispose()
        } catch (Exception) { }
    }
}

public class SqliteDatabaseHost : IDisposable {
    public const SqliteInterruptCode int32 = 9
    public const DefaultCommandTimeoutSeconds int32 = 5
    private const DefaultBusyWaitMs int32 = 5000
    private const ProgressInstructions int32 = 1000

    private let dbGate SemaphoreSlim = SemaphoreSlim(1, 1)
    private let hostCts CancellationTokenSource = CancellationTokenSource()
    private let enableClockTestFunctions bool
    private let writerOptions JsonWriterOptions = JsonWriterOptions{
        Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Indented: false
    }
    private var connection SqliteConnection? = nil
    private var currentPath string? = nil
    private var connectionGeneration int64 = 0L
    private var disposed int32 = 0

    public init(enableClockTestFunctions bool = false) {
        this.enableClockTestFunctions = enableClockTestFunctions
    }

    public func Open(path string) DbOpenResult {
        return OpenAsync(path, CancellationToken.None).GetAwaiter().GetResult()
    }

    public async func OpenAsync(path string, cancellationToken CancellationToken) Task[DbOpenResult] {
        if string.IsNullOrWhiteSpace(path) {
            throw InvalidRpcParamsException("Parameter 'path' must be a non-empty database path.")
        }

        using let linkedCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, hostCts.Token)
        await dbGate.WaitAsync(linkedCts.Token)
        try {
            ThrowIfDisposed()
            // Bump generation immediately on close so any stale queued query targeting the previous DB is fenced out.
            CloseCurrentLocked()

            let csb = SqliteConnectionStringBuilder()
            csb.DataSource = path
            csb.Mode = SqliteOpenMode.ReadWriteCreate
            csb.Pooling = false

            let conn = SqliteConnection(csb.ToString())
            try {
                conn.Open()
                if enableClockTestFunctions {
                    conn.CreateFunction[int64]("s11_test_slow_statement", () -> {
                        Thread.Sleep(5200)
                        return 17L
                    })
                }

                // Enforce Galaxy required SQLite pragmas on every connection open.
                let _ = ExecuteAllResultSetsLocked(conn, "PRAGMA journal_mode = WAL;", Array.Empty[DbParameterBinding](), DefaultCommandTimeoutSeconds)
                let _ = ExecuteAllResultSetsLocked(conn, "PRAGMA foreign_keys = ON;", Array.Empty[DbParameterBinding](), DefaultCommandTimeoutSeconds)
                let _ = ExecuteAllResultSetsLocked(conn, "PRAGMA busy_timeout = $DefaultBusyWaitMs;", Array.Empty[DbParameterBinding](), DefaultCommandTimeoutSeconds)

                let journalMode = ExecuteScalarStringLocked(conn, "PRAGMA journal_mode;")
                let foreignKeys = ExecuteScalarInt64Locked(conn, "PRAGMA foreign_keys;")
                let busyTimeout = ExecuteScalarInt64Locked(conn, "PRAGMA busy_timeout;")
                let sqliteVersion = ExecuteScalarStringLocked(conn, "SELECT sqlite_version();")

                connection = conn
                currentPath = path
                let _ = Interlocked.Increment(ref connectionGeneration)

                let res = DbOpenResult()
                res.Path = path
                res.SqliteVersion = sqliteVersion
                res.JournalMode = journalMode
                res.ForeignKeys = foreignKeys
                res.BusyTimeout = busyTimeout
                return res
            } catch (ex SqliteException) {
                try { conn.Dispose() } catch (Exception) { }
                throw SqliteOperationException(
                    ex.Message,
                    ex.SqliteErrorCode,
                    ex.SqliteExtendedErrorCode,
                    ex.SqliteErrorCode == SqliteInterruptCode
                )
            } catch (Exception) {
                try { conn.Dispose() } catch (Exception) { }
                rethrow
            }
        } finally {
            let _ = dbGate.Release()
        }
    }

    public func Exec(sql string, parameters []DbParameterBinding) DbExecResult {
        return ExecAsync(sql, parameters, CancellationToken.None).GetAwaiter().GetResult()
    }

    public async func ExecAsync(
        sql string,
        parameters []DbParameterBinding,
        cancellationToken CancellationToken
    ) Task[DbExecResult] {
        return await ExecAsync(sql, parameters, cancellationToken, nil)
    }

    public async func ExecAsync(
        sql string,
        parameters []DbParameterBinding,
        cancellationToken CancellationToken,
        onExecutionStarting Action?
    ) Task[DbExecResult] {
        if string.IsNullOrWhiteSpace(sql) {
            throw InvalidRpcParamsException("Parameter 'sql' must be a non-empty SQL string.")
        }

        let expectedGen = Volatile.Read(in connectionGeneration)
        using let interruptGuard = PendingDbQuery(sql, parameters, 0L, expectedGen, cancellationToken, hostCts.Token)
        await dbGate.WaitAsync(interruptGuard.WaitCancellationToken)
        try {
            ThrowIfDisposed()
            let conn = RequireOpenConnectionForGenerationLocked(expectedGen)
            let bound = interruptGuard.TryBindHandle(conn.Handle)
            if bound {
                onExecutionStarting?.Invoke()
            }
            if !bound || !interruptGuard.TryEnterExecution() {
                throw SqliteOperationException(
                    "SQLite exec statement was cancelled before execution started.",
                    SqliteInterruptCode,
                    SqliteInterruptCode,
                    true
                )
            }
            let wasAutocommit = IsAutocommit(conn)
            try {
                try {
                    let affected = ExecuteAllResultSetsLocked(
                        conn,
                        sql,
                        parameters,
                        DefaultCommandTimeoutSeconds
                    )
                    let res = DbExecResult()
                    res.AffectedRows = affected
                    return res
                } finally {
                    // Stop synchronized sqlite3_interrupt signaling BEFORE any rollback or gate release.
                    interruptGuard.MarkFinished()
                }
            } catch (ex SqliteException) {
                RollbackIfLeftOpenLocked(conn, wasAutocommit)
                let interrupted = ex.SqliteErrorCode == SqliteInterruptCode || interruptGuard.WasAborted
                let code = if interrupted && ex.SqliteErrorCode != SqliteInterruptCode {
                    SqliteInterruptCode
                } else {
                    ex.SqliteErrorCode
                }
                throw SqliteOperationException(
                    ex.Message,
                    code,
                    ex.SqliteExtendedErrorCode,
                    interrupted
                )
            } catch (ex InvalidOperationException) {
                RollbackIfLeftOpenLocked(conn, wasAutocommit)
                if IsParameterBindingError(ex) {
                    throw InvalidRpcParamsException(ex.Message)
                }
                rethrow
            } catch (ex ArgumentException) {
                RollbackIfLeftOpenLocked(conn, wasAutocommit)
                throw InvalidRpcParamsException(ex.Message)
            } catch (Exception) {
                RollbackIfLeftOpenLocked(conn, wasAutocommit)
                rethrow
            }
        } finally {
            interruptGuard.MarkFinished()
            let _ = dbGate.Release()
        }
    }

    // Phase 1 captures the connection generation and arms the timer without holding the DB gate.
    public func BeginQuery(
        sql string,
        parameters []DbParameterBinding,
        timeoutMs int64,
        clock TimeProvider,
        connectionCt CancellationToken
    ) PendingDbQuery {
        return BeginQueuedQuery(sql, parameters, timeoutMs, clock, connectionCt, true)
    }

    // The FIFO executor can defer generation fencing for queries queued behind a db.open.
    internal func BeginQueuedQuery(
        sql string,
        parameters []DbParameterBinding,
        timeoutMs int64,
        clock TimeProvider,
        connectionCt CancellationToken,
        enforceExpectedGeneration bool
    ) PendingDbQuery {
        if string.IsNullOrWhiteSpace(sql) {
            throw InvalidRpcParamsException("Parameter 'sql' must be a non-empty SQL string.")
        }
        if timeoutMs < 0L || timeoutMs > int64(int32.MaxValue) {
            throw InvalidRpcParamsException("Parameter 'timeoutMs' must be between 0 and ${int32.MaxValue}.")
        }

        let expectedGen = if enforceExpectedGeneration { Volatile.Read(in connectionGeneration) } else { 0L }
        let pending = PendingDbQuery(sql, parameters, timeoutMs, expectedGen, connectionCt, hostCts.Token)
        pending.EnforceExpectedGeneration = enforceExpectedGeneration
        try {
            pending.ArmTimer(clock)
        } catch (Exception) {
            pending.Dispose()
            rethrow
        }
        return pending
    }

    // Phase 2: awaits the cancelable serialized DB gate (failing promptly on timeout or shutdown
    // without disturbing an active query), enforces connection generation fencing, consumes every
    // result set, and enforces the streaming JSON output byte budget incrementally.
    public func ExecuteQueryToJsonUtf8Async(
        pending PendingDbQuery,
        maxResultJsonBytes int32,
        onExecutionStarting Action?,
        onLockWait Action? = nil
    ) Task[[]uint8] {
        return ExecuteQueryToJsonUtf8Async(pending, maxResultJsonBytes, onExecutionStarting, onLockWait, nil)
    }

    internal async func ExecuteQueryToJsonUtf8Async(
        pending PendingDbQuery,
        maxResultJsonBytes int32,
        onExecutionStarting Action?,
        onLockWait Action?,
        onNativeStep Action?
    ) Task[[]uint8] {
        var gateHeld = false
        try {
            try {
                await dbGate.WaitAsync(pending.WaitCancellationToken)
                gateHeld = true
            } catch (OperationCanceledException) {
                if pending.WasTimedOut {
                    throw SqliteOperationException(
                        "SQLite query timed out while waiting for the database connection lock.",
                        SqliteInterruptCode,
                        SqliteInterruptCode,
                        true
                    )
                }
                throw SqliteOperationException(
                    "SQLite query was cancelled because the RPC connection closed.",
                    SqliteInterruptCode,
                    SqliteInterruptCode,
                    true
                )
            }

            ThrowIfDisposed()
            let conn = if pending.EnforceExpectedGeneration {
                RequireOpenConnectionForGenerationLocked(pending.ExpectedGeneration)
            } else {
                RequireOpenConnectionLocked()
            }
            if !pending.TryBindHandle(conn.Handle) || !pending.TryEnterExecution() {
                throw SqliteOperationException(
                    "SQLite query interrupted before execution started.",
                    SqliteInterruptCode,
                    SqliteInterruptCode,
                    true
                )
            }

            let wasAutocommit = IsAutocommit(conn)
            let timed = pending.TimeoutMs > 0L
            let handle = conn.Handle!!

            try {
                try {
                    if timed {
                        raw.sqlite3_progress_handler(handle, ProgressInstructions, PollCancellation, pending)
                        // A short write can reach COMMIT before its first progress callback.
                        raw.sqlite3_commit_hook(handle, PollCancellation, pending)
                        onExecutionStarting?.Invoke()
                        return ExecuteTimedBatch(handle, pending, maxResultJsonBytes, onLockWait, onNativeStep)
                    }
                    using let cmd = conn.CreateCommand()
                    cmd.CommandText = pending.Sql
                    cmd.CommandTimeout = DefaultCommandTimeoutSeconds
                    BindParameters(cmd, pending.Parameters)

                    onExecutionStarting?.Invoke()

                    using let ms = MemoryStream()
                    using let writer = Utf8JsonWriter(ms, writerOptions)
                    EnsureOutputBudget(writer, 24L, maxResultJsonBytes)
                    if pending.WaitCancellationToken.IsCancellationRequested || !pending.TryEnterExecution() {
                        throw SqliteOperationException(
                            "SQLite query interrupted before execution started.",
                            SqliteInterruptCode,
                            SqliteInterruptCode,
                            true
                        )
                    }
                    using let reader = cmd.ExecuteReader()
                    try {
                        var result ([]uint8)? = nil
                        var hasResultSet = true
                        while hasResultSet {
                            if result == nil && reader.FieldCount > 0 {
                                WriteResultSetWithBudget(writer, reader, maxResultJsonBytes)
                                result = FinishQueryResult(writer, ms, maxResultJsonBytes)
                            } else {
                                // Drain later result sets so batch errors and interrupts still surface.
                                while reader.Read() { }
                            }
                            hasResultSet = reader.NextResult()
                        }

                        if let captured = result {
                            return captured
                        }
                        writer.WriteStartObject()
                        writer.WritePropertyName("columns")
                        writer.WriteStartArray()
                        writer.WriteEndArray()
                        writer.WritePropertyName("rows")
                        writer.WriteStartArray()
                        writer.WriteEndArray()
                        writer.WriteEndObject()
                        return FinishQueryResult(writer, ms, maxResultJsonBytes)
                    } catch (Exception) {
                        AbortBatchLocked(handle, reader)
                        rethrow
                    }
                } finally {
                    // Guarantee no interrupt signal can ever fire during rollback or touch the next query.
                    pending.MarkFinished()
                    if timed {
                        raw.sqlite3_commit_hook(handle, nil, nil)
                        raw.sqlite3_progress_handler(handle, 0, nil, nil)
                        let _ = raw.sqlite3_busy_timeout(handle, DefaultBusyWaitMs)
                    }
                }
            } catch (ex SqliteException) {
                RollbackIfLeftOpenLocked(conn, wasAutocommit)
                let interrupted = ex.SqliteErrorCode == SqliteInterruptCode || pending.WasTimedOut || pending.WasAborted
                let code = if interrupted && ex.SqliteErrorCode != SqliteInterruptCode {
                    SqliteInterruptCode
                } else {
                    ex.SqliteErrorCode
                }
                throw SqliteOperationException(
                    ex.Message,
                    code,
                    ex.SqliteExtendedErrorCode,
                    interrupted
                )
            } catch (ex InvalidOperationException) {
                RollbackIfLeftOpenLocked(conn, wasAutocommit)
                if IsParameterBindingError(ex) {
                    throw InvalidRpcParamsException(ex.Message)
                }
                rethrow
            } catch (ex ArgumentException) {
                RollbackIfLeftOpenLocked(conn, wasAutocommit)
                throw InvalidRpcParamsException(ex.Message)
            } catch (Exception) {
                RollbackIfLeftOpenLocked(conn, wasAutocommit)
                rethrow
            }
        } finally {
            pending.MarkFinished()
            pending.Dispose()
            if gateHeld {
                let _ = dbGate.Release()
            }
        }
    }

    private func ExecuteTimedBatch(
        handle sqlite3, pending PendingDbQuery, maxResultJsonBytes int32, onLockWait Action?, onNativeStep Action?
    ) []uint8 {
        let batch = TimedSqliteBatch(handle, pending, onLockWait, onNativeStep)
        // SQLite, not a string splitter, parses the next statement and returns the UTF-8 tail.
        let sql = Encoding.UTF8.GetBytes(pending.Sql + "\u0000")
        var offset = 0
        var captured = false
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, writerOptions)
        EnsureOutputBudget(writer, 24L, maxResultJsonBytes)
        while offset < sql.Length - 1 {
            SqliteException.ThrowExceptionForRC(raw.sqlite3_busy_timeout(handle, 0), handle)
            using let stmt = batch.Prepare(ReadOnlySpan[uint8](sql).Slice(offset), out let length)
            if length == 0 {
                break
            }
            offset += length
            if stmt.IsInvalid {
                continue
            }
            // Some pragmas (including busy_timeout) execute at prepare time.
            SqliteException.ThrowExceptionForRC(raw.sqlite3_busy_timeout(handle, 0), handle)
            batch.Bind(stmt, pending.Parameters)
            var rc = batch.Step(stmt)
            let fieldCount = raw.sqlite3_column_count(stmt)
            let capture = !captured && fieldCount > 0
            if capture {
                WriteResultSetStart(writer, stmt, fieldCount, maxResultJsonBytes)
            }
            while rc == raw.SQLITE_ROW {
                if capture {
                    WriteResultRowWithBudget(writer, stmt, fieldCount, maxResultJsonBytes)
                }
                rc = batch.Step(stmt)
            }
            if capture {
                writer.WriteEndArray()
                writer.WriteEndObject()
                writer.Flush()
                EnsureOutputBudget(writer, 0L, maxResultJsonBytes)
                captured = true
            }
        }
        if !captured {
            writer.WriteStartObject()
            writer.WritePropertyName("columns")
            writer.WriteStartArray()
            writer.WriteEndArray()
            writer.WritePropertyName("rows")
            writer.WriteStartArray()
            writer.WriteEndArray()
            writer.WriteEndObject()
        }
        return FinishQueryResult(writer, ms, maxResultJsonBytes)
    }

    private func FinishQueryResult(writer Utf8JsonWriter, ms MemoryStream, maxResultJsonBytes int32) []uint8 {
        writer.Flush()
        if ms.Length > int64(maxResultJsonBytes) {
            throw ResponseSizeLimitExceededException(
                "Serialized SQLite query result (${ms.Length} bytes) exceeds maximum response budget ($maxResultJsonBytes bytes)."
            )
        }
        return ms.ToArray()
    }

    private func AbortBatchLocked(handle sqlite3, reader SqliteDataReader) {
        // Dispose resets the current statement before lazily preparing the tail, which can clear
        // the interrupt. Block new prepares until disposal finishes, then restore before rollback.
        let previousLimit = raw.sqlite3_limit(handle, raw.SQLITE_LIMIT_SQL_LENGTH, 0)
        try {
            raw.sqlite3_interrupt(handle)
            reader.Dispose()
        } finally {
            let _ = raw.sqlite3_limit(handle, raw.SQLITE_LIMIT_SQL_LENGTH, previousLimit)
        }
    }

    private func WriteResultSetWithBudget(
        writer Utf8JsonWriter,
        reader SqliteDataReader,
        maxResultJsonBytes int32
    ) {
        let fieldCount = reader.FieldCount
        WriteResultSetStart(writer, reader.Handle!!, fieldCount, maxResultJsonBytes)
        while reader.Read() {
            WriteResultRowWithBudget(writer, reader.Handle!!, fieldCount, maxResultJsonBytes)
        }
        writer.WriteEndArray()
        writer.WriteEndObject()
    }

    private func WriteResultSetStart(
        writer Utf8JsonWriter, stmt sqlite3_stmt, fieldCount int32, maxResultJsonBytes int32
    ) {
        EnsureOutputBudget(writer, 24L, maxResultJsonBytes)
        writer.WriteStartObject()

        writer.WritePropertyName("columns")
        writer.WriteStartArray()
        for i in 0 ... fieldCount {
            let colName = raw.sqlite3_column_name(stmt, i).utf8_to_string()
            EnsureJsonEscapedStringBudget(writer, colName, maxResultJsonBytes)
            writer.WriteStringValue(colName)
            EnsureOutputBudget(writer, 8L, maxResultJsonBytes)
        }
        writer.WriteEndArray()

        writer.WritePropertyName("rows")
        writer.WriteStartArray()
    }

    private func WriteResultRowWithBudget(
        writer Utf8JsonWriter, stmt sqlite3_stmt, fieldCount int32, maxResultJsonBytes int32
    ) {
        EnsureOutputBudget(writer, 8L, maxResultJsonBytes)
        writer.WriteStartArray()
        for i in 0 ... fieldCount {
            WriteColumnValueWithBudget(writer, stmt, i, maxResultJsonBytes)
        }
        writer.WriteEndArray()
        writer.Flush()
        EnsureOutputBudget(writer, 4L, maxResultJsonBytes)
    }

    private func CurrentJsonBytes(writer Utf8JsonWriter) int64 -> writer.BytesCommitted + int64(writer.BytesPending)

    private func EnsureOutputBudget(writer Utf8JsonWriter, additionalEstimatedBytes int64, maxResultJsonBytes int32) {
        let projected = CurrentJsonBytes(writer) + additionalEstimatedBytes
        if projected > int64(maxResultJsonBytes) {
            throw ResponseSizeLimitExceededException(
                "SQLite query result exceeds maximum response budget ($maxResultJsonBytes bytes)."
            )
        }
    }

    private func EnsureJsonEscapedUtf8Budget(
        writer Utf8JsonWriter,
        utf8Span ReadOnlySpan[uint8],
        maxResultJsonBytes int32,
        out isValidUtf8 bool
    ) {
        isValidUtf8 = true
        let maxRemaining = int64(maxResultJsonBytes) - CurrentJsonBytes(writer) - 2L
        if maxRemaining < 0L {
            throw ResponseSizeLimitExceededException(
                "SQLite query result exceeds maximum response budget ($maxResultJsonBytes bytes)."
            )
        }

        let encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
        var escapedBytes int64 = 0L
        var i = 0
        let len = utf8Span.Length
        while i < len {
            let b = int32(utf8Span[i])
            if b < 0x80 {
                if b >= 0x20 && b < 0x7F && b != 0x22 && b != 0x5C {
                    escapedBytes += 1L
                } else if b == 0x22 || b == 0x5C || b == 0x08 || b == 0x09 || b == 0x0A || b == 0x0C || b == 0x0D {
                    escapedBytes += 2L
                } else {
                    escapedBytes += 6L
                }
                i += 1
            } else {
                let status = Rune.DecodeFromUtf8(utf8Span.Slice(i), out let rune, out let consumed)
                if status == OperationStatus.Done {
                    if encoder.WillEncode(rune.Value) {
                        escapedBytes += if rune.IsBmp { 6L } else { 12L }
                    } else {
                        escapedBytes += int64(rune.Utf8SequenceLength)
                    }
                    i += if consumed > 0 { consumed } else { 1 }
                } else {
                    isValidUtf8 = false
                    escapedBytes += 6L
                    i += if consumed > 0 { consumed } else { 1 }
                }
            }

            if escapedBytes > maxRemaining {
                throw ResponseSizeLimitExceededException(
                    "SQLite query result exceeds maximum response budget ($maxResultJsonBytes bytes)."
                )
            }
        }
    }

    private func EnsureJsonEscapedStringBudget(
        writer Utf8JsonWriter,
        text string,
        maxResultJsonBytes int32
    ) {
        let maxRemaining = int64(maxResultJsonBytes) - CurrentJsonBytes(writer) - 2L
        if maxRemaining < 0L {
            throw ResponseSizeLimitExceededException(
                "SQLite query result exceeds maximum response budget ($maxResultJsonBytes bytes)."
            )
        }

        let span = text.AsSpan()
        let encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
        var escapedBytes int64 = 0L
        var i = 0
        let len = span.Length
        while i < len {
            let code = int32(span[i])
            if code < 0x80 {
                if code >= 0x20 && code < 0x7F && code != 0x22 && code != 0x5C {
                    escapedBytes += 1L
                } else if code == 0x22 || code == 0x5C || code == 0x08 || code == 0x09 || code == 0x0A || code == 0x0C || code == 0x0D {
                    escapedBytes += 2L
                } else {
                    escapedBytes += 6L
                }
                i += 1
            } else {
                let status = Rune.DecodeFromUtf16(span.Slice(i), out let rune, out let consumed)
                if status == OperationStatus.Done {
                    if encoder.WillEncode(rune.Value) {
                        escapedBytes += if rune.IsBmp { 6L } else { 12L }
                    } else {
                        escapedBytes += int64(rune.Utf8SequenceLength)
                    }
                    i += if consumed > 0 { consumed } else { 1 }
                } else {
                    escapedBytes += 6L
                    i += if consumed > 0 { consumed } else { 1 }
                }
            }

            if escapedBytes > maxRemaining {
                throw ResponseSizeLimitExceededException(
                    "SQLite query result exceeds maximum response budget ($maxResultJsonBytes bytes)."
                )
            }
        }
    }

    private func WriteColumnValueWithBudget(
        writer Utf8JsonWriter,
        stmt sqlite3_stmt,
        ordinal int32,
        maxResultJsonBytes int32
    ) {
        // Inspect native SQLite storage class and byte length via sqlite3_column_type / sqlite3_column_bytes
        // BEFORE materializing TEXT or BLOB cells so oversized values such as SELECT zeroblob(200000000)
        // or high-expansion escaped TEXT fail immediately against the response budget without huge allocations.
        {
            let colType = raw.sqlite3_column_type(stmt, ordinal)
            if colType == raw.SQLITE_NULL {
                EnsureOutputBudget(writer, 8L, maxResultJsonBytes)
                writer.WriteNullValue()
                return
            }
            if colType == raw.SQLITE_INTEGER {
                EnsureOutputBudget(writer, 24L, maxResultJsonBytes)
                writer.WriteNumberValue(raw.sqlite3_column_int64(stmt, ordinal))
                return
            }
            if colType == raw.SQLITE_FLOAT {
                let d = raw.sqlite3_column_double(stmt, ordinal)
                if !double.IsFinite(d) {
                    throw InvalidOperationException(
                        "SQLite query returned non-finite REAL value '$d' in column '${raw.sqlite3_column_name(stmt, ordinal).utf8_to_string()}', which cannot be serialized as a JSON number."
                    )
                }
                EnsureOutputBudget(writer, 32L, maxResultJsonBytes)
                writer.WriteNumberValue(d)
                return
            }
            if colType == raw.SQLITE_TEXT {
                let byteLen = int64(raw.sqlite3_column_bytes(stmt, ordinal))
                if byteLen < 0L {
                    throw ResponseSizeLimitExceededException(
                        "SQLite query result exceeds maximum response budget ($maxResultJsonBytes bytes)."
                    )
                }
                EnsureOutputBudget(writer, byteLen + 2L, maxResultJsonBytes)
                if byteLen == 0L {
                    writer.WriteStringValue(ReadOnlySpan[uint8].Empty)
                    EnsureOutputBudget(writer, 2L, maxResultJsonBytes)
                    return
                }
                let textSpan = raw.sqlite3_column_blob(stmt, ordinal)
                EnsureJsonEscapedUtf8Budget(writer, textSpan, maxResultJsonBytes, out let isValidUtf8)
                if isValidUtf8 {
                    writer.WriteStringValue(textSpan)
                } else {
                    let s = raw.sqlite3_column_text(stmt, ordinal).utf8_to_string()
                    EnsureJsonEscapedStringBudget(writer, s, maxResultJsonBytes)
                    writer.WriteStringValue(s)
                }
                EnsureOutputBudget(writer, 2L, maxResultJsonBytes)
                return
            }
            if colType == raw.SQLITE_BLOB {
                let byteLen = int64(raw.sqlite3_column_bytes(stmt, ordinal))
                if byteLen < 0L {
                    throw ResponseSizeLimitExceededException(
                        "SQLite query result exceeds maximum response budget ($maxResultJsonBytes bytes)."
                    )
                }
                let base64Len = ((byteLen + 2L) / 3L) * 4L + 2L
                EnsureOutputBudget(writer, base64Len + 6L, maxResultJsonBytes)
                let blobSpan = raw.sqlite3_column_blob(stmt, ordinal)
                writer.WriteBase64StringValue(blobSpan)
                EnsureOutputBudget(writer, 4L, maxResultJsonBytes)
                return
            }
        }

        throw InvalidOperationException("Unexpected SQLite storage class.")
    }

    private func RequireOpenConnectionLocked() SqliteConnection {
        if connection == nil {
            throw InvalidOperationException("No SQLite database is open. Call 'db.open' or pass '--db <path>' first.")
        }
        return connection!!
    }

    private func RequireOpenConnectionForGenerationLocked(expectedGeneration int64) SqliteConnection {
        let conn = RequireOpenConnectionLocked()
        if expectedGeneration <= 0L || Volatile.Read(in connectionGeneration) != expectedGeneration {
            throw InvalidOperationException("Active SQLite connection changed or closed before queued operation could execute.")
        }
        return conn
    }

    private func ExecuteAllResultSetsLocked(
        conn SqliteConnection,
        sql string,
        parameters []DbParameterBinding,
        commandTimeoutSeconds int32
    ) int32 {
        using let cmd = conn.CreateCommand()
        cmd.CommandText = sql
        cmd.CommandTimeout = commandTimeoutSeconds
        BindParameters(cmd, parameters)
        using let reader = cmd.ExecuteReader()
        try {
            var hasMore = true
            while hasMore {
                while reader.Read() { }
                hasMore = reader.NextResult()
            }
            return reader.RecordsAffected
        } catch (Exception) {
            AbortBatchLocked(conn.Handle!!, reader)
            rethrow
        }
    }

    private func ExecuteScalarStringLocked(conn SqliteConnection, sql string) string {
        using let cmd = conn.CreateCommand()
        cmd.CommandText = sql
        cmd.CommandTimeout = DefaultCommandTimeoutSeconds
        let val = cmd.ExecuteScalar()
        if val == nil || val is DBNull {
            return ""
        }
        return Convert.ToString(val, CultureInfo.InvariantCulture) ?? ""
    }

    private func ExecuteScalarInt64Locked(conn SqliteConnection, sql string) int64 {
        using let cmd = conn.CreateCommand()
        cmd.CommandText = sql
        cmd.CommandTimeout = DefaultCommandTimeoutSeconds
        let val = cmd.ExecuteScalar()
        if val == nil || val is DBNull {
            return 0L
        }
        return Convert.ToInt64(val, CultureInfo.InvariantCulture)
    }

    private func IsAutocommit(conn SqliteConnection) bool {
        if let h = conn.Handle {
            return raw.sqlite3_get_autocommit(h) != 0
        }
        return true
    }

    private func RollbackIfLeftOpenLocked(conn SqliteConnection, wasAutocommitBefore bool) {
        if !wasAutocommitBefore {
            return
        }
        if !IsAutocommit(conn) {
            try {
                using let rb = conn.CreateCommand()
                rb.CommandText = "ROLLBACK;"
                rb.CommandTimeout = DefaultCommandTimeoutSeconds
                let _ = rb.ExecuteNonQuery()
            } catch (Exception) { }
        }
    }

    private func IsParameterBindingError(ex InvalidOperationException) bool {
        let msg = ex.Message
        if msg.Contains("Must add values for the following parameters", StringComparison.OrdinalIgnoreCase) {
            return true
        }
        return string.Equals(ex.Source, "Microsoft.Data.Sqlite", StringComparison.OrdinalIgnoreCase) &&
               msg.Contains("parameter", StringComparison.OrdinalIgnoreCase)
    }

    private func BindParameters(cmd SqliteCommand, parameters []DbParameterBinding) {
        for p in parameters {
            let param = SqliteParameter()
            param.ParameterName = p.Name
            if p.Kind == DbParamKind.Null {
                param.Value = DBNull.Value
            } else if p.Kind == DbParamKind.Integer {
                param.SqliteType = SqliteType.Integer
                param.Value = p.IntValue
            } else if p.Kind == DbParamKind.Real {
                param.SqliteType = SqliteType.Real
                param.Value = p.RealValue
            } else {
                param.SqliteType = SqliteType.Text
                param.Value = p.TextValue ?? ""
            }
            let _ = cmd.Parameters.Add(param)
        }
    }

    private func CloseCurrentLocked() {
        if let conn = connection {
            let _ = Interlocked.Increment(ref connectionGeneration)
            connection = nil
            currentPath = nil
            try {
                conn.Close()
            } catch (Exception) { }
            try {
                conn.Dispose()
            } catch (Exception) { }
        }
    }

    private func ThrowIfDisposed() {
        if Volatile.Read(in disposed) != 0 {
            throw ObjectDisposedException("SqliteDatabaseHost")
        }
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        // Cancel all active and queued DB operations BEFORE acquiring dbGate so shutdown never stalls.
        try {
            hostCts.Cancel()
        } catch (ObjectDisposedException) { }

        dbGate.Wait()
        try {
            CloseCurrentLocked()
        } finally {
            let _ = dbGate.Release()
        }
        dbGate.Dispose()
        hostCts.Dispose()
    }

    shared {
        private func PollCancellation(state object) int32 {
            return if cast[PendingDbQuery](state).StopRequested { 1 } else { 0 }
        }

        public func ParseParameters(paramsObj JsonElement) []DbParameterBinding {
            if !paramsObj.TryGetProperty("parameters", out let paramProp) ||
               paramProp.ValueKind == JsonValueKind.Null {
                return Array.Empty[DbParameterBinding]()
            }

            let list = List[DbParameterBinding]()
            if paramProp.ValueKind == JsonValueKind.Array {
                var idx = 1
                for item in paramProp.EnumerateArray() {
                    let name = "$" + idx.ToString(CultureInfo.InvariantCulture)
                    list.Add(ToBinding(name, item))
                    idx += 1
                }
                return list.ToArray()
            }
            if paramProp.ValueKind == JsonValueKind.Object {
                let seenNormalized = HashSet[string](StringComparer.Ordinal)
                for prop in paramProp.EnumerateObject() {
                    let rawName = prop.Name
                    let normalized = ValidateAndNormalizeParameterName(rawName)
                    if !seenNormalized.Add(normalized) {
                        throw InvalidRpcParamsException(
                            "Ambiguous duplicate SQL parameter name '$rawName' (collides with normalized parameter '$normalized')."
                        )
                    }
                    list.Add(ToBinding(rawName, prop.Value))
                }
                return list.ToArray()
            }
            throw InvalidRpcParamsException("Parameter 'parameters' must be a JSON array, object, or null.")
        }

        private func ValidateAndNormalizeParameterName(rawName string) string {
            if string.IsNullOrWhiteSpace(rawName) {
                throw InvalidRpcParamsException("SQL parameter name must be non-empty and non-whitespace.")
            }
            for i in 0 ... rawName.Length {
                let ch = rawName[i]
                if char.IsWhiteSpace(ch) || char.IsControl(ch) {
                    throw InvalidRpcParamsException("SQL parameter name '$rawName' must not contain whitespace or control characters.")
                }
            }
            let first = rawName[0]
            let core = if first == '$' || first == '@' || first == ':' {
                rawName.Substring(1)
            } else {
                rawName
            }
            if core.Length == 0 {
                throw InvalidRpcParamsException("SQL parameter name '$rawName' must include an identifier after prefix '$first'.")
            }
            return core
        }

        private func ToBinding(name string, elem JsonElement) DbParameterBinding {
            if elem.ValueKind == JsonValueKind.Null {
                return DbParameterBinding(name, DbParamKind.Null, 0L, 0.0, nil)
            }
            if elem.ValueKind == JsonValueKind.True {
                return DbParameterBinding(name, DbParamKind.Integer, 1L, 0.0, nil)
            }
            if elem.ValueKind == JsonValueKind.False {
                return DbParameterBinding(name, DbParamKind.Integer, 0L, 0.0, nil)
            }
            if elem.ValueKind == JsonValueKind.Number {
                let rawText = elem.GetRawText()
                let isFloatLiteral = rawText.IndexOf('.') >= 0 ||
                                     rawText.IndexOf('e') >= 0 ||
                                     rawText.IndexOf('E') >= 0
                if !isFloatLiteral {
                    if !elem.TryGetInt64(out let i64) {
                        throw InvalidRpcParamsException(
                            "Integer SQL parameter '$name' value '$rawText' is outside signed 64-bit integer range."
                        )
                    }
                    return DbParameterBinding(name, DbParamKind.Integer, i64, 0.0, nil)
                }
                if !elem.TryGetDouble(out let d) || !double.IsFinite(d) {
                    throw InvalidRpcParamsException(
                        "Floating-point SQL parameter '$name' value '$rawText' is not a finite IEEE-754 double."
                    )
                }
                return DbParameterBinding(name, DbParamKind.Real, 0L, d, nil)
            }
            if elem.ValueKind == JsonValueKind.String {
                return DbParameterBinding(name, DbParamKind.Text, 0L, 0.0, elem.GetString() ?? "")
            }
            throw InvalidRpcParamsException("SQL parameter '$name' must be a JSON scalar (null, boolean, number, or string).")
        }
    }
}
