# ADR-0015: Concurrency Patterns P6–P10

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

Beyond generation fencing, epochs, identity slots, admission leases, and commit
gates ([ADR-0012](0012-concurrency-patterns-p1-to-p5.md)), the runtime requires
reusable primitives for foreign callback teardown, single-assignment process and
per-generation configuration, single-flight shared lookups with ready-result
caching, non-poisoning recursive-read reader/writer locks with lock-order
enforcement and bounded acquisition, and bounded teardown drains that report
budget overruns rather than stalling indefinitely. All primitives must obey
[ADR-0008](0008-executors-owned-tasks-and-async-discipline.md) (no discarded
tasks, no synchronous blocking waits or polling loops, no synchronous locks held
across `await`, and waiter completions strictly outside internal locks) and
remain NativeAOT/trim-clean with deterministic `TimeProvider` virtual time.

## Decision

Place the P6–P10 primitives in
[`Galaxy.Base.Concurrency`](../../src/Galaxy.Base/Concurrency/) alongside P1–P5:

1. **Outbound callback gates (`OutboundGate`, `OutboundDispatchLease`,
   `OutboundCloseOutcome`, `OutboundCloseResult`).** Track active dispatching
   thread ids (`ManagedThreadId`) and in-flight callback counts using a
   zero-allocation primary-thread slot with overflow dictionary support for
   concurrent dispatching threads. `Close()` and `CloseAsync(budget)` require an
   explicit finite, non-negative `TimeSpan` budget (rejecting negative and
   `Timeout.InfiniteTimeSpan` budgets), latch the closed flag synchronously
   under the internal gate so no new dispatch can begin, detect re-entrant close
   calls from inside a dispatching callback thread and return
   `OutboundCloseOutcome.Reentrant` without deadlocking, wait bounded by the
   remaining end-to-end `TimeProvider` deadline (`budget - elapsed`) using
   unlinkable per-waiter nodes (`WaiterList`) so cancelled or timed-out waits
   retain zero waiter state (`OutboundCloseOutcome.Quiesced` or
   `OutboundCloseOutcome.TimedOut`), and leave a tombstone (`IsTombstone` /
   `OutboundGate.CreateTombstone`) so late closers receive
   `OutboundCloseOutcome.Tombstone` cleanly. The last dispatching lease detaches
   all waiter nodes under the gate and signals them outside the lock with
   `TaskCreationOptions.RunContinuationsAsynchronously`.
2. **Set-once / first writer wins (`SetOnce[T]`).** Implement an atomic
   lock-free cell via `Interlocked.CompareExchange` and `Volatile.Read` over a
   private immutable box reference. Boxing into a private cell supports value
   types, reference types, and nullable types uniformly (including `nil` or
   `default(T)` as valid first values). Losing writers are rejected cleanly
   without mutating state (`TrySet`, `SetOrThrow`, `GetOrSet`, `TryGet`,
   `HasValue`, `Value`).
3. **Single-flight with ready-result cache (`SingleFlightCache[TKey, TValue]`).**
   Deduplicate concurrent in-flight invocations per key so all concurrent
   callers await one shared execution and observe its result or fault. Faults
   are shared by the concurrent flight and are not placed in the ready-result
   cache, allowing subsequent callers to retry cleanly. Successful results are
   stored in the ready-result cache so later callers return immediately without
   re-invoking the factory. Caller cancellation registrations are installed
   before starting synchronous factory execution so cancelling the sole caller
   during startup cancels the shared invocation token immediately; cancelling
   one waiter while others remain preserves the shared flight, and the shared
   `CancellationTokenSource` is disposed only after both the flight runner and
   any asynchronous cancellation complete.
4. **Lock discipline (`LockTimeouts`, `LockOrderChecker`,
   `RecursiveReadWriteLock`, `OrderedMutex`, `UnlockNotification`,
   `WaiterList`).**
   - `LockTimeouts` centralizes canonical budgets including the 30 s session
     lock timeout, 5 s workspace/per-path/client-metadata/outbound-close timeouts,
     and cross-process operation-lock constants.
   - `RecursiveReadWriteLock` tracks `(LockOwner.Id, ManagedThreadId)` read
     depths and writer ownership without poisoning on exceptions inside held
     `IDisposable` guards. Non-`async` entry points establish the caller's
     `AsyncLocal` `LockOwner` and contended awaits preserve the caller's
     `SynchronizationContext`/`TaskScheduler`, so independent async callers
     sharing a single-worker scheduler never suffer false recursion collisions
     while captured-context callers retain accurate ownership, read depth,
     recursion rejection, and lock-order checks. A caller already holding a read
     lock enters nested reads immediately even while a writer is queued; new
     readers wait behind queued writers. Same-owner write-to-read,
     write-to-write, and read-to-write recursion reject immediately with
     `LockRecursionException`.
   - Acquisition waits verify `CancellationToken.IsCancellationRequested` and
     `elapsed >= timeout` under the internal monitor before mutating ownership
     on both initial entry and every retry wakeup, use `TimeProvider` timers
     (defaulting to 30 s for `CreateSessionLock`), and use O(1) unlinkable
     per-waiter nodes (`WaiterList`) for both bounded waits and
     missed-wakeup-free unlock notifications (`SubscribeUnlock`), completing
     waiters strictly outside internal monitors.
   - `LockOrderChecker` enforces a strictly increasing `LockRank` hierarchy
     (`ManagedSettingsCommitGate < EventInterestMutex < RegistryMap <
     SessionLock < WorkspaceLock < PerPathFileLock`), checking wait-free
     same-instance recursive reads first so legitimate synchronous listener
     re-entry (`RegistryMap` read → `SessionLock` read → recursive `RegistryMap`
     read) succeeds while taking `EventInterestMutex` under `SessionLock` or
     taking `ManagedSettingsCommitGate` while holding any state lock is rejected
     immediately. Pure violation detection (`DetectViolation`) is separated from
     callback/exception reporting (`ReportViolation`) so user violation
     callbacks never run while any primitive's internal monitor is held.
     Checking is enabled by default in Debug builds and `-p:GalaxyLockOrderChecks=true`
     builds via `LockOrderDefaults.{Debug,Release}.gs`, activated automatically
     for Release test runs via test-assembly `[ModuleInitializer]` hooks calling
     `LockOrderChecker.EnableDefaultForTests()`, and kept off by default with
     zero test-assembly overhead in published Release runtime binaries.
5. **Bounded teardown (`BoundedTeardown`, `TeardownStep`, `TeardownStepReport`,
   `BoundedTeardownReport`).** Require an explicit finite, non-negative
   `TimeSpan` budget and an injected `TimeProvider`. `DrainAsync` and
   `DrainStepsAsync` arm the budget deadline timer before starting step
   delegates on the ThreadPool so synchronously blocking delegates cannot stall
   teardown past its budget, use an atomic single-winner latch per step
   (`Interlocked.CompareExchange`: pending / completed / timed-out / canceled)
   so a step that completes or faults before budget expiry is never overwritten
   by delayed continuation scheduling while an over-budget step is never
   reported as succeeded, observe orphaned background work cleanly, defer
   `CancellationTokenSource` disposal until orchestrator, steps, and
   cancellation finish, invoke optional over-budget callbacks, and return a
   structured report of elapsed time, timeout status, completed steps,
   incomplete/skipped steps, and faulted steps.

## Alternatives Considered

- **Wrapping `ReaderWriterLockSlim` directly for P9:** Rejected because
  `ReaderWriterLockSlim.TryEnter*` blocks threads synchronously on wall-clock
  time rather than supporting async `TimeProvider`-driven virtual-time deadlines,
  does not support writer-preference fairness combined with deadlock-free
  recursive reads across async waiters, and cannot offer subscribe-before-attempt
  async unlock notifications.
- **Using a runtime reflection scan or process-global mutable flag for the lock
  ordering checker:** Rejected because reflection conflicts with NativeAOT/full
  trimming and process-global test toggles create cross-test interference under
  parallel xUnit execution. Compile-time defaults combined with injectable
  checkers and thread-local scoped overrides keep Release overhead minimal and
  tests deterministic.
- **Allowing unbounded `Timeout.InfiniteTimeSpan` budgets in `BoundedTeardown`:**
  Rejected because every drain must specify an explicit finite budget and report
  overruns rather than hanging indefinitely.

## Consequences

- All P6–P10 primitives pass the repository layering and compiled IL
  async-discipline gates with an empty blocking allowlist and zero NativeAOT or
  trimming warnings.
- [Concurrency tests](../../test/Galaxy.Base.Tests/Concurrency/) verify every
  timeout boundary deterministically on `ManualTimeProvider` with zero
  wall-clock delays, verify out-of-lock waiter completion under a re-entering
  `SynchronizationContext`, and run a seeded randomized interleaving stress test
  for `OutboundGate` on every OS leg.
