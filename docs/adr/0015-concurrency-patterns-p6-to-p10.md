# ADR-0015: Concurrency Patterns P6–P10

- **Status:** Accepted
- **Date:** 2026-12-17

## Terminology update (2026-12-22)

The workspace lock described below is now `SessionDirectoryLock`, the
session-directory creation mutex. Its lock order and timeout are unchanged.
See [ADR-0097](0097-session-directory-and-loopback-tcp.md).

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
   concurrent dispatching threads. `Close()` takes a non-waiting snapshot;
   `CloseAsync(budget)` requires a finite, non-negative `TimeSpan` budget. Both
   latch the closed flag synchronously
   under the internal gate so no new dispatch can begin, detect re-entrant close
   calls from inside a dispatching callback thread and return
   `OutboundCloseOutcome.Reentrant` without deadlocking, wait bounded by the
   remaining end-to-end `TimeProvider` deadline (`budget - elapsed`) using
   unlinkable per-waiter nodes (`WaiterList`) so cancelled or timed-out waits
   retain zero waiter state (`OutboundCloseOutcome.Quiesced` or
   `OutboundCloseOutcome.TimedOut`), and leave a tombstone (`IsTombstone` /
   `OutboundGate.CreateTombstone`) so late closers receive
   `OutboundCloseOutcome.Tombstone` cleanly. The last dispatching lease detaches
   waiters under the gate, records when quiescence occurred, and resolves them
   against their individual deadlines using a timestamp sampled only after
   detachment, outside the lock. Waiter continuations use
   `TaskCreationOptions.RunContinuationsAsynchronously`.
   A timer delivered before its deadline is rearmed, not treated as expiry.
   Inline deliveries are processed off the arming stack in the timer callback's
   execution context. Consecutive early deliveries back off on the injected
   timer; if the remaining budget rounds to zero, request a wider wakeup
   without changing the absolute deadline. Budgets longer than the system
   timer range are scheduled in multiple bounded arms.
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
   cache, allowing subsequent callers to retry cleanly. Key comparisons are
   serialized under the cache monitor; factories and waiter completion run
   outside it. Successful results are stored in the ready-result cache so
   later callers return immediately without re-invoking the factory. Caller
   cancellation registrations are installed before starting synchronous
   factory execution, so cancelling the sole caller during startup cancels
   the shared invocation token immediately. Cancelling
   one waiter while others remain preserves the shared flight, and the shared
   `CancellationTokenSource` is disposed only after both the flight runner and
   any asynchronous cancellation complete. A publication failure is shared by
   the original waiters. In-flight entries are removed by identity, not by
   re-invoking the user comparer after the factory completes.
4. **Lock discipline (`LockTimeouts`, `LockOrderChecker`,
   `RecursiveReadWriteLock`, `OrderedMutex`, `UnlockNotification`,
   `WaiterList`).**
   - `LockTimeouts` centralizes canonical budgets including the 30 s session
     lock timeout, 5 s workspace/per-path/client-metadata/outbound-close timeouts,
     and cross-process operation-lock constants.
   - `RecursiveReadWriteLock` and `OrderedMutex` track the logical async flow,
     not the OS thread ([#62](https://github.com/intergalactive/galaxy/issues/62)).
     Ownership, recursion depth, and lock ranks survive thread hops. Before
     using either an async acquisition or a synchronous try-acquire, enter a caller-owned
     `using let owner = LockOwnerScope.Enter()` and keep the scope active while
     using its guards. The acquisition APIs throw `InvalidOperationException`
     immediately if there is no scope. Open it in the caller before invoking
     a helper that returns a guard: `AsyncLocal` flows down into the helper,
     but changes made inside it cannot establish ownership in its caller.
     Nested scopes reuse the active owner and restore the enclosing scope on
     disposal. Disposing the outer scope throws and leaves it active while
     any guard or pending acquisition still belongs to it. A nested scope
     likewise cannot close while an acquisition attempt authorized by it or one of its
     descendants is in progress, even before it queues. Once a scope closes, captured execution contexts
     cannot acquire through that frame or enter a nested scope under it.
     Contended awaits preserve the caller's `SynchronizationContext`/`TaskScheduler`.
     P9 guards can be held across awaits and disposed on any thread without
     transferring ownership to that thread's flow. Actual synchronous locks
     (such as `Monitor` and `ReaderWriterLockSlim`) remain barred across awaits.
     Acquisitions of different locks share the scoped owner, so rank
     checks apply across held guards. The rank check and grant record are
     atomic for that owner, including queued retries. Reports run outside
     both the primitive monitor and the owner's rank monitor.
     A queued acquisition records its owner
     and mode on that lock. Until it is granted, canceled, or timed out, any
     second acquisition by that owner on the same lock throws
     `LockRecursionException` before enqueueing, including try-acquire probes
     and mutex entry. A second read also rejects while the first is pending:
     read recursion starts only after the first read guard is granted. This
     prevents same-flow acquisitions from waiting behind one another when
     writers have priority.
     While any acquisition is pending, the owner also rejects new entry to a
     different lock with `InvalidOperationException`, even if it is free and
     higher-ranked. Otherwise the owner could hold the higher lock while
     waiting for another flow that needs it before releasing the lower lock.
     Await the pending acquisition first or use an independent owner. A
     recursive read on an already-held lock is exempt: it never waits.
     `OwnedTaskScope.Spawn` and `DedicatedThreadFactory` clear inherited lock
     scopes but preserve other execution-context values. Independent workers
     enter their own scope before acquiring. For raw `Task.Run`, suppress
     `ExecutionContext` flow around scheduling and restore it before awaiting;
     `Task.Run` alone inherits the scope. A flow
     already holding a read lock enters nested reads immediately even while a
     writer is queued; new readers wait behind queued writers. Same-owner write-to-read,
     write-to-write, and read-to-write recursion reject immediately with
     `LockRecursionException`.
   - On initial entry and each retry, sample elapsed time outside both monitors.
     Enter both without blocking, otherwise release any monitor held, wait on
     the contended monitor alone, and retry with a fresh sample. Also resample
     if the primitive's or owner's acquisition state changed since the sample,
     even if both monitor entries succeeded. Reject expiry and recheck
     cancellation before recording a grant or waiter. Clock and timer calls
     never run under either monitor. Waits use `TimeProvider` timers
     (defaulting to 30 s for `CreateSessionLock`), and recompute the remaining
     budget from the original start immediately before arming each timer and
     after each early delivery. Clock sampling and rearming stay outside both
     monitors.
     Queued acquisitions arm cancellation and their deadline before calling a
     report-only order reporter. Cancellation and expiry withdraw the pending
     claim before its continuation resumes, even if the reporter is blocked.
     Withdrawing the last queued writer notifies eligible readers outside the
     monitor.
     Waits use O(1) unlinkable
     per-waiter nodes (`WaiterList`) for both bounded waits and
     missed-wakeup-free unlock notifications (`SubscribeUnlock`), completing
     waiters strictly outside internal monitors.
     Use `using` for an unlock subscription and pass it to the corresponding
     try-acquire overload to unlink it immediately on success. On failure the
     subscription stays usable; dispose abandoned subscriptions to unlink and
     cancel pending notification waits.
   - `LockOrderChecker` enforces a strictly increasing `LockRank` hierarchy
     (`ManagedSettingsCommitGate < EventInterestMutex < RegistryMap <
     SessionLock < WorkspaceLock < PerPathFileLock`), checking wait-free
     same-instance recursive reads first so legitimate synchronous listener
     re-entry (`RegistryMap` read → `SessionLock` read → recursive `RegistryMap`
     read) succeeds while taking `EventInterestMutex` under `SessionLock` or
     taking `ManagedSettingsCommitGate` while holding any state lock is rejected
     immediately. Pure violation detection (`DetectViolation`) is separated from
     callback/exception reporting (`ReportViolation`) so user violation
     callbacks never run while any primitive's internal monitor is held. If
     a reporter throws, the acquisition releases its new guard or unlinks its
     pending waiter before propagating the exception.
     Checking is enabled by default in Debug builds and `-p:GalaxyLockOrderChecks=true`
     builds via `LockOrderDefaults.{Debug,Release}.gs`, activated automatically
     for Release test runs via test-assembly `[ModuleInitializer]` hooks calling
     `LockOrderChecker.EnableDefaultForTests()`, and kept off by default with
     zero test-assembly overhead in published Release runtime binaries.
5. **Bounded teardown (`BoundedTeardown`, `TeardownStartupExecutor`,
   `TeardownStep`, `TeardownStepReport`, `BoundedTeardownReport`).** Require an explicit finite, non-negative
   `TimeSpan` budget and an injected `TimeProvider`. `DrainAsync` and
   `DrainStepsAsync` arm the deadline timer using the budget remaining
   since the original start, before dispatching delegates on dedicated
   background threads. Create and publish a disarmed timer before arming
   it so even inline delivery can rearm it. Do not start new delegates once
   the budget is exhausted; prestarted tasks instead go directly to
   observation and remain eligible at the inclusive boundary.
   A shared executor caps concurrent startup
   at four threads by default; callers can share a separately configured executor.
   A slot is released when the delegate returns or throws, not when the drain
   times out. At capacity, a new step is reported as `StartupCapacityExhausted`
   and subsequent steps are skipped rather than queued. Asynchronous work after
   startup and prestarted tasks do not occupy a slot.
   An admitted worker must atomically claim startup before invoking the
   delegate. If cancellation or timeout has already won, the worker releases
   its slot without invoking the delegate. A claimed startup may still race
   with cancellation and must cooperate with the budget token.
   Timer delivery and elapsed-time detection share one cancellation path. The
   drain atomically claims cancellation or timeout before signaling the budget
   token, then publishes the decision, so cooperative work cannot convert an
   already-canceled step into a success. A completion or fault observed by the
   worker at or before the deadline is on time; an observation strictly after
   it is late ([#63](https://github.com/intergalactive/galaxy/issues/63)).
   Reserve the observation before sampling outside the monitor. A budget timer
   that fires during the sample leaves the decision to that observation;
   caller cancellation can still claim the step.
   No producer timestamps are used. Timer expiry is strictly after the inclusive
   boundary, and a claimed result survives a delayed reporting continuation.
   Observe orphaned
   background work cleanly (including a prestarted task with zero budget), defer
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

## Compiled async-discipline exceptions

- The [suppression file](../../test/Galaxy.Architecture.Tests/async-discipline-suppressions.txt)
  records five exact `DiscardedTask` false positives. Each key names one
  method overload and one async state-machine site. No blocking-wait,
  polling-loop, or lock-across-await rule is suppressed for P6–P10.
  The existing `OwnedTaskScope` shutdown-race exemptions still cover only
  the two exact `WhenAny` sites: both completion tasks are independently
  owned and cannot fault, and the winner is explicitly awaited.

| Site | Why the task is not discarded |
|---|---|
| `SingleFlightCache.AwaitFlightAsync` (`WaitAsync`) | Awaits the cancellable wait under `finally`, which disposes the registration. |
| `SingleFlightCache.RunFlightAsync` (factory invocation) | Checks for null, awaits the task, and publishes result, fault, or cancellation to the shared completion. |
| `SingleFlightCache.CancelFlightAsync`, `BoundedTeardown.BudgetState.RunCancelAsync` (`CancelAsync`) | Both await cancellation callbacks, observe callback faults, and release their CTS lifetime claim in `finally`. |
| `BoundedTeardown.RunStepObservedAsync` (`InvokeStartup`) | Null means no delegate started; the worker awaits every started task even if the teardown caller already returned. |

## Consequences

- [Concurrency tests](../../test/Galaxy.Base.Tests/Concurrency/) verify every
  timeout boundary with virtual time and verify out-of-lock waiter completion
  under a re-entering `SynchronizationContext`. Longer stress and retention
  checks are opt-in: run Base tests with `GALAXY_CONCURRENCY_STRESS=1`.
