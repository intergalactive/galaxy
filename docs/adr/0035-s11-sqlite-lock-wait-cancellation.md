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
`CommandTimeout` is not a VM execution deadline. In a batch, the provider
counts successful execution toward its retry budget. Checking cancellation
from its timeout getter also leaves a gap: the next step can succeed after
cancellation if the writer releases the lock during the provider's sleep.

## Decision

Keep `sqlite3_interrupt` for active VM work. For a `db.query` with a positive
`timeoutMs`, use SQLitePCLRaw over the same provider-owned connection. Disable
the native busy handler while the timed batch holds the database gate. Own
`BUSY` retries with cancellation-aware waits of up to 25 ms and check
cancellation immediately before every prepare and step, including re-entry
after a wait. Only resume a live VM; never reset or replay a statement.
`LOCKED` and `BUSY_SNAPSHOT` are returned without retrying.

Install SQLitePCLRaw's [progress handler](https://sqlite.org/c3ref/progress_handler.html)
with a 1,000-instruction interval for timed batches. Its callback polls
cancellation without calling back into SQLite. A deadline can fire after the
managed check but before the first step, which can clear an interrupt sent to
an idle connection. A [commit hook](https://sqlite.org/c3ref/commit_hook.html)
also vetoes commits after cancellation so a short write cannot slip through
before the first progress poll. These checks do not undo a commit that
already completed.

The five-second busy budget is per statement and counts only time spent
waiting, including waits during prepare and step. Successful work in a batch
does not spend this budget. The query's admission deadline is independent
and can end a wait earlier. This applies the five-second setting to lock
contention rather than elapsed statement execution.

Finalize statements before disarming the interrupt guard. Remove both
callbacks and reapply the 5 s native timeout while holding the gate, then
perform any rollback and release the gate. Disposal still cancels before
waiting for the gate and never closes a handle to force cancellation.

## Alternatives considered

- **Custom `sqlite3_busy_handler` with provider retries:** Can poll a cancellation flag and return
  zero, but that still returns `SQLITE_BUSY`. Provider retries must observe
  cancellation independently. SQLitePCLRaw 3.0.5 does not expose
  `sqlite3_busy_handler`, and installing one would require an additional native
  binding and callback lifetime management. It also clears the native timeout.
- **Short native waits with a provider timeout override:** Does not prevent
  an additional step after cancellation during the provider's retry sleep.
  The provider's cumulative elapsed time also starves later statements.
- **Interrupt alone:** Retain it for VM execution; an interrupt sent to an idle
  connection is not a substitute for checking cancellation inside the VM.
- **WAL alone:** WAL reduces reader/writer blocking but still allows only one
  writer at a time.

## Consequences

The contention regressions cover keeping the competing lock held and releasing
it after cancellation. A retry-boundary regression counts native steps so an
interrupt on an already-running VM cannot conceal an unwanted extra step.
The statement-entry regressions suppress the interrupt signal, then verify the
progress and commit hooks prevent a long and a short write from committing.
A separate regression releases the competing lock
after a successful statement took more than five seconds and verifies that the
later writer still succeeds. The three-second cancellation test threshold is
not a real-time guarantee. Already-admitted native work remains cooperative;
scheduling, native I/O, cleanup, and reply delivery are not bounded by the
retry intervals.

`db.open`, `db.exec` and untimed queries still use their existing busy behavior.
Timed SQL sees the scoped zero native timeout rather than the managed wait
budget. The host reinstates the five-second native timeout afterward. This
decision covers the spike only.

## Open questions

- #42 tracks the allowed cancellation overshoot and which phases the deadline
  covers, including queueing, lock waits, cleanup, and reply delivery. Clarify
  whether a multi-statement call needs a shared busy budget instead of the
  per-statement budget used here.
