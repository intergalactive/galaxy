# ADR-0012: Concurrency Patterns P1–P5

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

Work can outlive the registration, activity, or selection that authorized it.
Checking freshness before an asynchronous operation does not protect its
result. Conversely, closing a connection must reject new work immediately
without interrupting a commit already in progress. This ADR implements the
primitives from Architecture and Hosting §8.6 (P1–P5), not their runtime
call sites.

## Decision

Keep the reusable fences and gates in
[`Galaxy.Base.Concurrency`](../../src/Galaxy.Base/Concurrency/). The owner
chooses when to publish a result, close a gate, and wait for outstanding work.

1. **Registry generations.** `GenerationRegistry[T].Register` assigns a fresh
   `uint64` from one process-wide sequence shared across payload types. It
   fails on exhaustion rather than reusing a generation. `TryUpdate` changes
   a payload in place without creating a new registration. `TryCommit`,
   `TryUpdate`, and `TryRemove` check both id and generation under the same
   lock as the operation. `EventDedupHistory` indexes `(id, generation,
   eventId)` in a hash set and queues first insertions for FIFO eviction.
   The default limit is 10,000 distinct keys; duplicates do not refresh order.
2. **Idle epochs.** `IdleEpochs` uses a wrapping `uint64` activity epoch.
   Beginning activity clears the finalized and claimed epochs; zero is a
   valid epoch, not an empty marker. Only the current, finalized epoch can
   claim, only once, and never below the minimum claim epoch. A positive
   signed modular difference orders counters within a half-range (less than
   2⁶³ steps). Owners must raise the minimum within that forward range;
   a distance of exactly 2⁶³ is ambiguous and does not advance it. The
   minimum follows activity once reached, so an old floor cannot become a
   future barrier after a long run.
3. **Selection identity.** `IdentitySlot[T]` allocates a fresh token on each
   replacement, even for equal data. Acquisition runs outside the lock.
   `Object.ReferenceEquals` and synchronous publication are one locked step.
   Reentrant acquisitions are rejected. If publication settles an
   acquisition task inline, its continuation yields and waits for the
   publication to release the lock before handling the result or fault.
   Optional cleanup of a stale result runs outside the lock.
4. **Admission leases.** `AdmissionGate` moves once from `Admitting{count}`
   to `Retiring`. Each `AdmissionLease` releases exactly once, including
   concurrent or mixed synchronous and asynchronous disposal. Leases retain
   bookkeeping only. Waiters share a completion source with asynchronous
   continuations; cancellation abandons one wait, not the retirement.
   Waiters register cancellation outside the bookkeeping lock. The last
   release detaches the signal under the lock and completes it afterward:
   scheduling a continuation can synchronously enter a host dispatcher.
5. **Commit and registration gates.** `CommitGate.Close` sets the closed
   flag without waiting. Under the async mutex, the second flag check
   decides whether the commit is admitted. An admitted callback can run
   to completion even if close then races it. After close,
   `WaitForCommitsAsync` acquires and releases the mutex once.
   `RegistrationGate` reuses admission counting instead: registrations can
   overlap and hold their lease across awaits. `CloseAndWaitAsync` rejects
   new registrations and waits for the last lease to leave. A wait on an
   open gate snapshots the active leases under the bookkeeping lock.
   Subsequent admissions cannot extend that wait, even if the gate closes
   before it completes.

## Alternatives Considered

- A separate freshness check followed by an unlocked write permits replacement
  between the two operations. Keeping a synchronous lock across acquisition
  instead violates [ADR-0008](0008-executors-owned-tasks-and-async-discipline.md).
- Ordinary unsigned ordering fails at wrap. A single mutex for registrations
  would serialize unrelated asynchronous operations.

## Consequences

Registry and identity commit callbacks must be short, synchronous, and must
not replace their own fence. A commit must not await its own gate's drain.
Drain callers supply a cancellation token for their teardown budget. These
primitives start no background tasks and read no clock.

Sessions, State and Persistence §8.1 separately calls for refusing a
session removal attempt while admission is busy. `RetireAsync` follows the
draining P4 rule; it does not implement that session-specific removal policy.

[Concurrency tests](../../test/Galaxy.Base.Tests/Concurrency/) exercise stale
results, wraparound, cancellation, and close races. Seeded stress tests run
on every OS, schedule workers through `OwnedTaskScope`, and report the seed
on failure.
