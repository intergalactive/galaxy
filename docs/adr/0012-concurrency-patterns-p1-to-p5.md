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
2. **Idle epochs ([#57](https://github.com/intergalactive/galaxy/issues/57)).**
   The activity, finalized, claimed, and minimum claim epochs are `uint64`
   values with ordinary unsigned ordering. Activity at `UInt64.MaxValue`
   throws an invariant failure rather than reusing an epoch. Beginning
   activity clears the finalized and claimed epochs; zero is a valid
   epoch, not an empty marker. The minimum claim epoch can only increase,
   and a request more than one epoch ahead of the current epoch is rejected.
   A plan can claim only once, only for the current finalized epoch, and
   only at or above the minimum claim epoch.
3. **Selection identity.** `IdentitySlot[T]` allocates a fresh token on each
   replacement, even for equal data. Acquisition runs outside the lock.
   `Object.ReferenceEquals` and synchronous publication are one locked step.
   Reentrant acquisitions are rejected. If publication settles an
   acquisition task inline, its continuation yields and waits for the
   publication to release the lock before handling the result or fault.
   Optional cleanup of a stale result runs outside the lock.
4. **Admission leases ([#58](https://github.com/intergalactive/galaxy/issues/58)).**
   Each caller uses exactly one form of retirement. After either form moves
   the gate to `Retiring`, `TryAdmit` returns no lease (“admission is retiring”).
   - **Draining:** `RetireAsync` moves to `Retiring` immediately, then waits
     for the last lease to release. This form is used for cold-session
     state-only calls, revocable sandbox proxies, detached shells,
     repository-index members, and in-flight tool contexts. Canceling the
     wait does not reopen the gate.
   - **Refusing:** Only session registry entry removal uses this form.
     `TryRetireIfIdle` checks for outstanding leases and enters `Retiring` in
     one atomic step. A busy result (`false`, “admission busy”) changes
     nothing: new admissions still succeed. `RetireWhenIdleAsync` makes the
     same attempt and, if busy, subscribes to the next release under the
     same lock before waiting and retrying. Canceling a busy wait stops
     retries without closing admissions.

   Each `AdmissionLease` releases exactly once, including concurrent or mixed
   synchronous and asynchronous disposal. Waiters share notification sources
   with asynchronous continuations. Cancellation belongs to each waiter and
   is registered outside the bookkeeping lock. A release detaches any
   relevant signals under the lock and completes them afterward: scheduling
   a continuation can synchronously enter a host dispatcher.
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
- A single mutex for registrations would serialize unrelated asynchronous
  operations.

## Consequences

Registry and identity commit callbacks must be short, synchronous, and must
not replace their own fence. A commit must not await its own gate's drain.
Callers of either retirement wait supply a cancellation token for their
explicit teardown budget (P10); the refusing retry loop uses that same
budget for every attempt. These primitives start no background tasks and
read no clock.

[Concurrency tests](../../test/Galaxy.Base.Tests/Concurrency/) exercise stale
results, epoch exhaustion, cancellation, and both forms of retirement.
Seeded gate races run a bounded number of rounds by default.
Set `GALAXY_GATE_STRESS=1` for more rounds locally. The tests schedule
workers through `OwnedTaskScope` and report the seed on failure.
