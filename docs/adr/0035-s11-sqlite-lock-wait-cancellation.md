# ADR-0035: Make S11 timed SQLite lock waits cancellation-aware

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

S11 interrupts active SQLite VM work on cancellation, but
[`sqlite3_interrupt`](https://sqlite.org/c3ref/interrupt.html) is cooperative.
It does not wake SQLite's default busy-handler sleep. The pinned
Microsoft.Data.Sqlite 11.0.1 provider also retries `SQLITE_BUSY`/`SQLITE_LOCKED`
while [preparing](https://github.com/dotnet/efcore/blob/v11.0.1/src/Microsoft.Data.Sqlite.Core/SqliteCommand.cs#L465-L495)
and [stepping](https://github.com/dotnet/efcore/blob/v11.0.1/src/Microsoft.Data.Sqlite.Core/SqliteDataReader.cs#L148-L175)
statements, sleeping 150 ms between attempts. Its `Cancel()` is a no-op;
`CommandTimeout` is a lock retry budget, not a VM execution deadline.

## Decision

Keep `sqlite3_interrupt` for active VM work. For a `db.query` with a positive
`timeoutMs`, scope the native busy timeout to 25 ms while the operation owns the
database gate. The provider keeps its normal statement-level retries; the
spike does not resubmit SQL or replay a batch. Use a provider retry budget of
at most five seconds, or the rounded-up query timeout if smaller. After
cancellation the command's timeout getter returns the pinned provider's
[fail-fast value, `-1`](https://github.com/dotnet/efcore/blob/v11.0.1/src/Microsoft.Data.Sqlite.Core/SqliteDataRecord.cs#L428-L450),
so its next retry check stops even if SQLite reports `BUSY` rather than
`INTERRUPT`. Preserve the native extended error code and report the existing
RPC interruption classification.

Dispose the reader and command before disarming the interrupt guard, reapply
the 5 s native timeout while still holding the gate, then perform any rollback
and release the gate. Connection disposal still cancels first and waits for
the gate before closing the handle. Never close a handle to force cancellation.

## Alternatives considered

- **Custom `sqlite3_busy_handler`:** Can poll a cancellation flag and return
  zero, but that still returns `SQLITE_BUSY`. Provider retries must observe
  cancellation independently. SQLitePCLRaw 3.0.5 does not expose
  `sqlite3_busy_handler`, and installing one would require an additional native
  binding and callback lifetime management. It also clears the native timeout.
- **Interrupt alone:** Retain it for VM execution; it cannot replace busy-wait
  slicing or the provider retry check.
- **WAL alone:** WAL reduces reader/writer blocking but still allows only one
  writer at a time.

## Consequences

With the ordinary SQLite busy handler, cancellation need not wait for a full
five-second native busy window or an uncancelled provider retry budget. The
writer-contention regression waits for the provider's first busy retry and holds
the other connection's write lock until after the cancellation reply. Its
three-second test threshold is not a real-time guarantee. Scheduling, native
I/O, cleanup, and reply delivery are not bounded by the retry intervals.

`db.open`, `db.exec` and untimed queries still use their existing busy behavior.
Timed SQL sees the temporary native timeout; SQL that changes `busy_timeout`
can defeat slicing for the rest of that batch, and the host reinstates 5 s
afterward. Provider upgrades must rerun the contention test and recheck the
fail-fast value. This decision covers the spike only.

## Open questions

- #42 tracks the allowed cancellation overshoot and which phases the deadline
  covers, including queueing, lock waits, cleanup, and reply delivery.
