package Spike.S11.SqliteYaml

import Microsoft.Data.Sqlite
import SQLitePCL
import System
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
    private var activeHandle sqlite3? = nil
    private var timedOut bool = false
    private var finished bool = false
    private var timer ITimer? = nil
    private var disposed int32 = 0

    public prop Sql string
    public prop Parameters []DbParameterBinding
    public prop TimeoutMs int64
    internal var PreAcquiredGate bool

    public init(sql string, parameters []DbParameterBinding, timeoutMs int64) {
        Sql = sql
        Parameters = parameters
        TimeoutMs = timeoutMs
        PreAcquiredGate = false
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
            if timedOut || finished {
                return false
            }
            activeHandle = handle
            return true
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

    private func OnDeadlineElapsed() {
        var shouldStartNudge = false
        lock gate {
            if finished {
                return
            }
            timedOut = true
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
    }
}

public class SqliteDatabaseHost : IDisposable {
    public const SqliteInterruptCode int32 = 9
    private let dbGate SemaphoreSlim = SemaphoreSlim(1, 1)
    private let writerOptions JsonWriterOptions = JsonWriterOptions{
        Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Indented: false
    }
    private var connection SqliteConnection? = nil
    private var currentPath string? = nil
    private var disposed int32 = 0

    public func Open(path string) DbOpenResult {
        if string.IsNullOrWhiteSpace(path) {
            throw InvalidRpcParamsException("Parameter 'path' must be a non-empty database path.")
        }

        dbGate.Wait()
        try {
            ThrowIfDisposed()
            CloseCurrentLocked()

            let csb = SqliteConnectionStringBuilder()
            csb.DataSource = path
            csb.Mode = SqliteOpenMode.ReadWriteCreate
            csb.Pooling = false

            let conn = SqliteConnection(csb.ToString())
            try {
                conn.Open()

                // Enforce Galaxy required SQLite pragmas on every connection open.
                ExecuteNonQueryLocked(conn, "PRAGMA journal_mode = WAL;", Array.Empty[DbParameterBinding]())
                ExecuteNonQueryLocked(conn, "PRAGMA foreign_keys = ON;", Array.Empty[DbParameterBinding]())
                ExecuteNonQueryLocked(conn, "PRAGMA busy_timeout = 5000;", Array.Empty[DbParameterBinding]())

                let journalMode = ExecuteScalarStringLocked(conn, "PRAGMA journal_mode;")
                let foreignKeys = ExecuteScalarInt64Locked(conn, "PRAGMA foreign_keys;")
                let busyTimeout = ExecuteScalarInt64Locked(conn, "PRAGMA busy_timeout;")
                let sqliteVersion = ExecuteScalarStringLocked(conn, "SELECT sqlite_version();")

                connection = conn
                currentPath = path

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
        if string.IsNullOrWhiteSpace(sql) {
            throw InvalidRpcParamsException("Parameter 'sql' must be a non-empty SQL string.")
        }

        dbGate.Wait()
        try {
            ThrowIfDisposed()
            let conn = RequireOpenConnectionLocked()
            try {
                let affected = ExecuteNonQueryLocked(conn, sql, parameters)
                let res = DbExecResult()
                res.AffectedRows = affected
                return res
            } catch (ex SqliteException) {
                throw SqliteOperationException(
                    ex.Message,
                    ex.SqliteErrorCode,
                    ex.SqliteExtendedErrorCode,
                    ex.SqliteErrorCode == SqliteInterruptCode
                )
            }
        } finally {
            let _ = dbGate.Release()
        }
    }

    // Phase 1 (synchronous on the RPC reader loop): validate inputs, bind the active sqlite3 handle
    // immediately if the serialized DB gate is free, and arm the injected TimeProvider timer before
    // the server reads the next stdin frame, guaranteeing deterministic test synchronization.
    public func BeginQuery(
        sql string,
        parameters []DbParameterBinding,
        timeoutMs int64,
        clock TimeProvider
    ) PendingDbQuery {
        if string.IsNullOrWhiteSpace(sql) {
            throw InvalidRpcParamsException("Parameter 'sql' must be a non-empty SQL string.")
        }
        if timeoutMs < 0L || timeoutMs > int64(int32.MaxValue) {
            throw InvalidRpcParamsException("Parameter 'timeoutMs' must be between 0 and ${int32.MaxValue}.")
        }
        let pending = PendingDbQuery(sql, parameters, timeoutMs)
        if timeoutMs > 0L && dbGate.Wait(0) {
            pending.PreAcquiredGate = true
            if let conn = connection {
                let _ = pending.TryBindHandle(conn.Handle)
            }
        }
        try {
            pending.ArmTimer(clock)
        } catch (Exception) {
            pending.Dispose()
            if pending.PreAcquiredGate {
                let _ = dbGate.Release()
            }
            rethrow
        }
        return pending
    }

    // Phase 2 (executed on a worker task): ensures the serialized DB gate is held, binds conn.Handle
    // to the interrupt guard, runs the query, and encodes columns + typed rows via Utf8JsonWriter.
    public func ExecuteQueryToJsonUtf8(pending PendingDbQuery) []uint8 {
        if !pending.PreAcquiredGate {
            dbGate.Wait()
        }
        try {
            ThrowIfDisposed()
            let conn = RequireOpenConnectionLocked()
            if (!pending.PreAcquiredGate && !pending.TryBindHandle(conn.Handle)) || pending.WasTimedOut {
                throw SqliteOperationException(
                    "SQLite query interrupted by timeout deadline before execution started.",
                    SqliteInterruptCode,
                    SqliteInterruptCode,
                    true
                )
            }

            try {
                using let cmd = conn.CreateCommand()
                cmd.CommandText = pending.Sql
                cmd.CommandTimeout = 0
                BindParameters(cmd, pending.Parameters)

                using let reader = cmd.ExecuteReader()
                let fieldCount = reader.FieldCount

                using let ms = MemoryStream()
                using let writer = Utf8JsonWriter(ms, writerOptions)
                writer.WriteStartObject()

                writer.WritePropertyName("columns")
                writer.WriteStartArray()
                for i in 0 ... fieldCount {
                    writer.WriteStringValue(reader.GetName(i))
                }
                writer.WriteEndArray()

                writer.WritePropertyName("rows")
                writer.WriteStartArray()
                while reader.Read() {
                    writer.WriteStartArray()
                    for i in 0 ... fieldCount {
                        WriteColumnValue(writer, reader, i)
                    }
                    writer.WriteEndArray()
                }
                writer.WriteEndArray()

                writer.WriteEndObject()
                writer.Flush()
                return ms.ToArray()
            } catch (ex SqliteException) {
                let interrupted = ex.SqliteErrorCode == SqliteInterruptCode || pending.WasTimedOut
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
            } finally {
                // Guarantee no interrupt signal can ever fire after this statement finishes or touch the next query.
                pending.MarkFinished()
            }
        } finally {
            pending.Dispose()
            let _ = dbGate.Release()
        }
    }

    private func RequireOpenConnectionLocked() SqliteConnection {
        if let conn = connection {
            return conn
        }
        throw InvalidOperationException("No SQLite database is open. Call 'db.open' or pass '--db <path>' first.")
    }

    private func ExecuteNonQueryLocked(
        conn SqliteConnection,
        sql string,
        parameters []DbParameterBinding
    ) int32 {
        using let cmd = conn.CreateCommand()
        cmd.CommandText = sql
        cmd.CommandTimeout = 0
        BindParameters(cmd, parameters)
        return cmd.ExecuteNonQuery()
    }

    private func ExecuteScalarStringLocked(conn SqliteConnection, sql string) string {
        using let cmd = conn.CreateCommand()
        cmd.CommandText = sql
        cmd.CommandTimeout = 0
        let val = cmd.ExecuteScalar()
        if val == nil || val is DBNull {
            return ""
        }
        return Convert.ToString(val, CultureInfo.InvariantCulture) ?? ""
    }

    private func ExecuteScalarInt64Locked(conn SqliteConnection, sql string) int64 {
        using let cmd = conn.CreateCommand()
        cmd.CommandText = sql
        cmd.CommandTimeout = 0
        let val = cmd.ExecuteScalar()
        if val == nil || val is DBNull {
            return 0L
        }
        return Convert.ToInt64(val, CultureInfo.InvariantCulture)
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

    private func WriteColumnValue(writer Utf8JsonWriter, reader SqliteDataReader, ordinal int32) {
        if reader.IsDBNull(ordinal) {
            writer.WriteNullValue()
            return
        }
        let val = reader.GetValue(ordinal)
        if val is int64 {
            writer.WriteNumberValue(cast[int64](val))
        } else if val is float64 {
            writer.WriteNumberValue(cast[float64](val))
        } else if val is string {
            writer.WriteStringValue(cast[string](val))
        } else if val is []uint8 {
            writer.WriteBase64StringValue(ReadOnlySpan[uint8](cast[[]uint8](val)))
        } else {
            writer.WriteStringValue(Convert.ToString(val, CultureInfo.InvariantCulture) ?? "")
        }
    }

    private func CloseCurrentLocked() {
        if let conn = connection {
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
        dbGate.Wait()
        try {
            CloseCurrentLocked()
        } finally {
            let _ = dbGate.Release()
        }
        dbGate.Dispose()
    }

    shared {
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
                for prop in paramProp.EnumerateObject() {
                    list.Add(ToBinding(prop.Name, prop.Value))
                }
                return list.ToArray()
            }
            throw InvalidRpcParamsException("Parameter 'parameters' must be a JSON array, object, or null.")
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
                if elem.TryGetInt64(out let i64) {
                    return DbParameterBinding(name, DbParamKind.Integer, i64, 0.0, nil)
                }
                return DbParameterBinding(name, DbParamKind.Real, 0L, elem.GetDouble(), nil)
            }
            if elem.ValueKind == JsonValueKind.String {
                return DbParameterBinding(name, DbParamKind.Text, 0L, 0.0, elem.GetString() ?? "")
            }
            throw InvalidRpcParamsException("SQL parameter '$name' must be a JSON scalar (null, boolean, number, or string).")
        }
    }
}
