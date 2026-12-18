package Spike.S11.SqliteYaml

import Microsoft.Data.Sqlite
import SQLitePCL
import System
import System.Collections.Generic
import System.Diagnostics

internal class TimedSqliteBatch {
    private let handle sqlite3
    private let pending PendingDbQuery
    private let onLockWait Action?
    private let onNativeStep Action?
    private var lockWait TimeSpan

    public init(handle sqlite3, pending PendingDbQuery, onLockWait Action?, onNativeStep Action?) {
        this.handle = handle
        this.pending = pending
        this.onLockWait = onLockWait
        this.onNativeStep = onNativeStep
    }

    public func Prepare(sql ReadOnlySpan[uint8], out bytesConsumed int32) sqlite3_stmt {
        lockWait = TimeSpan.Zero
        while true {
            CheckCancellation()
            let rc = raw.sqlite3_prepare_v2(handle, sql, out let stmt, out let tail)
            if rc == raw.SQLITE_OK {
                bytesConsumed = sql.Length - tail.Length
                return stmt
            }
            stmt.Dispose()
            if !WaitToRetry(rc) {
                SqliteException.ThrowExceptionForRC(rc, handle)
            }
        }
    }

    public func Step(stmt sqlite3_stmt) int32 {
        while true {
            CheckCancellation()
            onNativeStep?.Invoke()
            let rc = raw.sqlite3_step(stmt)
            if rc == raw.SQLITE_ROW || rc == raw.SQLITE_DONE {
                return rc
            }
            // Only resume a live VM. SQLite can reset a halted statement on the next step.
            if raw.sqlite3_stmt_busy(stmt) == 0 || !WaitToRetry(rc) {
                SqliteException.ThrowExceptionForRC(rc, handle)
            }
        }
    }

    private func CheckCancellation() {
        if pending.WaitCancellationToken.IsCancellationRequested || !pending.TryEnterExecution() {
            throw SqliteOperationException(
                "SQLite query interrupted before the next native operation.", raw.SQLITE_INTERRUPT, raw.SQLITE_INTERRUPT, true
            )
        }
    }

    private func WaitToRetry(rc int32) bool {
        // A stale snapshot requires rollback and a new transaction, not another step.
        if (rc & 0xff) != raw.SQLITE_BUSY || raw.sqlite3_extended_errcode(handle) == raw.SQLITE_BUSY_SNAPSHOT {
            return false
        }
        CheckCancellation()
        let budget = TimeSpan.FromSeconds(SqliteDatabaseHost.DefaultCommandTimeoutSeconds)
        let remaining = budget - lockWait
        if remaining <= TimeSpan.Zero {
            return false
        }
        let delayMs = int32(Math.Ceiling(Math.Min(remaining.TotalMilliseconds, 25.0)))
        let start = Stopwatch.GetTimestamp()
        onLockWait?.Invoke()
        let _ = pending.WaitCancellationToken.WaitHandle.WaitOne(delayMs)
        lockWait += Stopwatch.GetElapsedTime(start)
        return lockWait < budget
    }

    public func Bind(stmt sqlite3_stmt, parameters []DbParameterBinding) {
        let count = raw.sqlite3_bind_parameter_count(stmt)
        if count == 0 {
            return
        }
        let bound = HashSet[int32]()
        for p in parameters {
            let index = FindParameter(stmt, p.Name)
            if index == 0 {
                continue
            }
            let rc = if p.Kind == DbParamKind.Null {
                raw.sqlite3_bind_null(stmt, index)
            } else if p.Kind == DbParamKind.Integer {
                raw.sqlite3_bind_int64(stmt, index, p.IntValue)
            } else if p.Kind == DbParamKind.Real {
                raw.sqlite3_bind_double(stmt, index, p.RealValue)
            } else {
                raw.sqlite3_bind_text(stmt, index, p.TextValue ?? "")
            }
            SqliteException.ThrowExceptionForRC(rc, handle)
            let _ = bound.Add(index)
        }
        if bound.Count != count {
            throw InvalidRpcParamsException("Must add values for the following parameters in the SQLite statement: " +
                string.Join(", ", MissingParameters(stmt, bound, count)))
        }
    }

    private func MissingParameters(stmt sqlite3_stmt, bound HashSet[int32], count int32) List[string] {
        let missing = List[string]()
        for i in 0 ... count {
            let index = i + 1
            if !bound.Contains(index) {
                missing.Add(raw.sqlite3_bind_parameter_name(stmt, index).utf8_to_string() ?? "?")
            }
        }
        return missing
    }

    private func FindParameter(stmt sqlite3_stmt, name string) int32 {
        var index = raw.sqlite3_bind_parameter_index(stmt, name)
        if index != 0 || name.StartsWith("@", StringComparison.Ordinal) ||
            name.StartsWith("$", StringComparison.Ordinal) || name.StartsWith(":", StringComparison.Ordinal) {
            return index
        }
        for prefix in []string{"@", "$", ":"} {
            let candidate = raw.sqlite3_bind_parameter_index(stmt, prefix + name)
            if candidate != 0 {
                if index != 0 {
                    throw InvalidRpcParamsException("Ambiguous SQLite parameter name '$name'.")
                }
                index = candidate
            }
        }
        return index
    }
}
