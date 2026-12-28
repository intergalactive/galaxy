# ADR-0008: Executors, Owned Tasks, and Compiled Async-Discipline Gates

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

Background tasks that outlive their owning scope, foreign callbacks or blocking
I/O loops that starve the .NET ThreadPool, synchronous blocking waits or busy
polling loops inside async call paths, and thread-affine synchronization locks
held across `await` cause deadlocks, shutdown races, and unobserved exceptions.
As established in [ADR-0001](0001-dotnet-11-and-gsharp-toolchain.md) and
[ADR-0005](0005-layering-exposure-and-seam-registry.md), G# builds do not run
Roslyn `DiagnosticAnalyzer`s during `dotnet build`, so concurrency discipline
must be enforced through explicit runtime primitives plus compiled IL checks.
The [S1 compiler and analyzer probe](../../spikes/S1-transport/VERDICT.md)
records both the analyzer limitation and the `GS0575` lock diagnostic.

## Decision

1. **Owned Background Tasks (`Galaxy.Base.Concurrency.OwnedTaskScope`):**
   - Background tasks spawned on the ThreadPool belong to an `OwnedTaskScope`
     (`IAsyncDisposable`, `IDisposable`).
   - `Spawn(Func[CancellationToken, Task])` and generic `Spawn[T](Func[CancellationToken, Task[T]])`
     register ownership before scheduling work and link the scope token with any
     caller-supplied `CancellationToken`. The captures, unstarted nested task,
     completion source, and caller handle are allocated before reservation. The
     nested task retains the worker, and the completion source supplies the
     public completion task, so no additional unwrap promise is needed.
     `Start(TaskScheduler.Default)` can publish the task before throwing. The
     worker atomically claims the reservation before initializing its scope
     frame. A failing `Start` rolls back only if it can atomically abandon the
     unclaimed reservation; if the worker has claimed it, the caller gets the
     handle and only the worker releases the reservation. A startup fault
     faults the handle and still releases the reservation. IL checks enforce the
     allocation-free window and the protected worker initialization.
   - Once `RequestShutdown()`, `ShutdownAsync`, `DisposeAsync`, or `Dispose`
     starts, all subsequent `Spawn` calls throw `ObjectDisposedException`.
   - Disposal, shutdown, and cancellation ownership latch atomically under a
     single lock so `CancellationTokenSource` is never disposed before
     cancellation triggers and completes. The parent token requests that same
     shutdown; it never cancels the private source directly. Synchronous
     disposal detaches the parent registration without waiting for it.
   - `ShutdownAsync(TimeSpan? timeout = nil)` establishes any finite positive
     `TimeProvider` deadline before triggering asynchronous cancellation
     (`CancelAsync`), applies the single remaining budget across both cancellation
     callbacks and task drain, and treats an expired timeout irrevocably (late
     completion never erases a `TimeoutException`). The timer's incomplete
     check and timeout publication share a lock with the success decision.
     If timer creation fails,
     shutdown still initiates cancellation; the caller can retry an unbounded
     wait. `DisposeAsync()` waits without a deadline.
   - Reentrant `ShutdownAsync()` / `DisposeAsync()` calls from inside an owned
     task (including nested scopes) are rejected immediately with
     `InvalidOperationException` via an `AsyncLocal` scope chain; workers may
     call non-blocking `RequestShutdown()` instead.
   - Synchronous `Dispose()` latches shutdown, triggers asynchronous
     cancellation without blocking on user callbacks, rejects new spawns, and
     defers `CancellationTokenSource` disposal until cancellation and all
     in-flight tasks exit.
   - Unhandled task faults are pre-observed (preventing
     `TaskScheduler.UnobservedTaskException`), preserved on
     `OwnedTaskHandle.Completion` / `Fault`, and retained in a bounded ring
     buffer (`DefaultMaxRetainedFaults = 64`, configurable) with
     `TotalFaultCount`, `DroppedFaultCount`, and consuming `DrainFaults()`.

2. **Dedicated Named OS Threads (`DedicatedThreadFactory` & `DedicatedThreadNames`):**
   - Continuous blocking loops and foreign callbacks run on named dedicated OS
     threads (`IsThreadPoolThread == false`) created via `DedicatedThreadFactory`
     with optional `isBackground` and `maxStackSize` parameters.
   - Exact thread name constants are defined in `DedicatedThreadNames`:
     - `CabiOutbound` = `"cabi-outbound"`
     - `RuntimeStdio` = `"runtime-stdio"`
     - `RuntimeTcpPrefix` = `"runtime-tcp-"` (`RuntimeTcp(id)` -> `"runtime-tcp-<id>"`)
     - `ProcessLogHeartbeat` = `"process-log-heartbeat"`
     - `ProcessLogRetention` = `"process-log-retention"`

3. **Compiled IL Async-Discipline Gates (`Galaxy.Architecture.Metadata` & `Galaxy.Architecture.Tests`):**
   - Extend the `System.Reflection.Metadata` PE reader with a complete ECMA-335
     IL bytecode decoder (`ILDecoder`) and concrete generic-substituting
     call/type resolver (`UninstantiatedTypeNames`).
   - Every solution product assembly must pass four compiled IL gates:
     1. **No detached tasks:** Rejects async-void state machines, which expose
        no handle for the owner. Tracks `Task`/`ValueTask`/`OwnedTaskHandle`
        productions (including `Task.Run`, `TaskFactory.StartNew`,
        `OwnedTaskScope.Spawn`, concrete generic returns such as `Func<Task>`
        and generic `Invoke<Task>`, and `newobj ValueTask`) across stack
        operations, locals, and hoisted async state-machine fields, rejecting
        popped, unconsumed, or overwritten-before-consumption tasks in both sync
        and `async` methods. Consumption on one path does not satisfy another.
        Task, awaiter, and owned-handle status or fault reads do not transfer
        ownership, and neither does `Task.Start`. `OwnedTaskHandle.Completion`
        carries its handle's obligation.
        `ConfigureAwait`, `AsTask`, and `GetAwaiter` carry the obligation to their
        result; observing or discarding that result does not consume it.
        `WaitAsync` creates a separately tracked wait: cancellation or timeout
        can finish it while the original task keeps running.
     2. **No blocking waits outside a signature-scoped allowlist:** Rejects
        `Task.Wait`, `Task.WaitAll`, `Task.WaitAny`, `Task<T>.get_Result`,
        `ValueTask<T>.get_Result`, explicit `*Awaiter.GetResult` across all
        blocks and exception handlers (`catch`/`finally`/`fault`/`filter`,
        exempting only structurally matched compiler-generated `await` sites), and
        `Thread.Sleep` unless the exact
        `<Assembly>|<TypeName>|<MethodName><Signature>|<TargetType>::<TargetMethod><TargetSignature>|<Rationale>`
        entry is listed in
        [`async-blocking-allowlist.txt`](../../test/Galaxy.Architecture.Tests/async-blocking-allowlist.txt).
        Both signatures keep the array shape from metadata, including rank.
        Stale allowlist entries fail the gate.
     3. **No polling loops outside the allowlist:** Tarjan SCC cycle detection
        rejects control-flow loops that poll `Task`/`ValueTask` readiness or
        status (`IsCompleted`, `IsCompletedSuccessfully`, `IsCanceled`,
        `IsFaulted`, `Status`), invoke `Thread.SpinWait`/`Thread.Yield`/
        `SpinWait.SpinOnce`, or tight-spin on `CancellationToken.IsCancellationRequested`.
        To detect tight cancellation polling, the graph cuts paths at work
        or suspension instructions and checks whether any polling cycle remains.
        `Volatile.Read`, `Interlocked.Read`, cancellation property getters and
        `ThrowIfCancellationRequested`, and await preparation (`GetAwaiter` or
        `ConfigureAwait` without a suspension) do not count as work.
        Leaves and exceptional routes traverse cleanup before their target.
        Awaiter readiness calls are exempt only at the matched compiler sites.
     4. **No sync lock held across `await`:** `gsc 0.6.85` rejects `await`
        inside `lock` at compile time with `GS0575` (verified by an isolated
        compile-failure fixture). In addition, CFG dataflow analysis over every
        `IAsyncStateMachine.MoveNext()` simulates actual `finally` handler
        control flow and separates failed acquisitions from successful ones,
        including `lockTaken`-guarded cleanup. Only a proven same-receiver
        release reduces the held depth; deep nesting remains conservatively
        held after overflow. The check rejects `Monitor`, `ReaderWriterLockSlim`,
        `SpinLock`, and `System.Threading.Lock` acquisitions held at any
        `AwaitUnsafeOnCompleted` / `AwaitOnCompleted` suspension point.

## Soundness and suppressions

The gates must be sound for the behavior they check: an unproved safe path is
a diagnostic, not a pass. A conservative false positive is preferable to a
missed violation. When product code is safe despite a diagnostic, record the
emitted suppression key and a reason establishing safety in the checked-in
[`async-discipline-suppressions.txt`](../../test/Galaxy.Architecture.Tests/async-discipline-suppressions.txt).
The key uses the rule ID, assembly, full declaring metadata type and method
signature, and a stable site identity within the body. For async state machines
it uses the originating method's signature. See
[ADR-0177](0177-stable-async-discipline-suppression-keys.md) for the key format
and regeneration command. IL offsets appear in diagnostics and only in keys
whose repeated call sites have colliding fingerprints.
Review suppressions like code. Missing reasons, duplicate entries, and entries
matching zero or multiple findings fail the gate. The existing blocking/polling
allowlist still records intentional exceptions to those rules.

## Analyzer scope

The gates are intraprocedural; they do not prove that a callee that receives a
task retains it, or track lock ownership across calls. Both gates route
`leave` and exceptions through enclosing cleanup before continuing; the
polling graph uses the same routing and keeps each cleanup continuation
separate. Task
analysis follows recognized compiler suspensions and checks obligations at
normal returns, handler exits, explicit throws that can escape, and implicit
exceptions that unwind through `finally` or `fault`. An argument transfers to
a callee only on normal completion; failed dispatch may not reach the callee.
Indirect calls use their standalone signatures for arguments and returned
tasks. An unreadable indirect signature is a finding. An `isinst` result of
null is not proof that the original task was null.
An explicit null comparison refines ownership only when it and its Boolean
branch can be reached only by fallthrough from the `ldnull` sequence.
Argument assignments and indirect writes through known local or argument
addresses retain ownership in their slots. `initobj` overwrites the slot.
`cpobj` copies tracked provenance through those same slots; raw block writes
invalidate destination provenance without settling the prior obligation.
An in-place `ValueTask` constructor that wraps a `Task` stores that obligation
in the addressed slot without pushing a result.
An indirect write only transfers ownership when its destination is proven to
escape, such as a static field address; an unknown destination retains the
obligation and invalidates slot provenance.
Instance field writes only hand off ownership when the field owner is known
to be a reference type and the receiver is not a tracked slot address. Local
and by-value struct field writes do not count as handoffs.
Passing a writable address to a call preserves the old task's obligation and
invalidates the addressed slot on both normal and exceptional returns.
Compiler await scheduling and framework builders registering framework
awaiters still transfer the awaiter obligation on normal completion.
The analysis does not check direct
implicit exceptional exits without cleanup. An exception that leaves an inner
cleanup but stays in an outer one invalidates the pending continuation; the
gate reports the unproved flow rather than resuming an inner `leave` target.
Only a trusted framework catch-all or identical type metadata handles prove a
match; identical rendered type names do not prove generic or assembly identity.
A typed rethrow uses its innermost catch's type handle as an upper bound. If a
match cannot be proved, the exception is considered possibly uncaught. The
task and lock analyses report reachable filters because they do not prove
safety after filter rejection. The polling analysis also reports a reachable
filter in a method with both polling and a reachable cycle, even if the
acceptance-only graph does not put the poll in that cycle. Lock analysis treats
unclassified IL as potentially throwing, treats guard values at joins as
unknown, and credits release only while the same receiver remains provable
along the path. Field receiver keys include the constructed declaring type.
For `Lock.Scope`, only a direct `Dispose` receiver may take the scope slot's
address without invalidating the release proof.
A guard addressed outside a proven direct `ref lockTaken`
argument to `Monitor` or `SpinLock` `Enter` / `TryEnter` is unknown throughout
the method.
Unresolved indirect stores also disable storage-backed guard facts.
The await exemption depends
on the compiler's checked branch, spill, builder call, and restore IL shape.
Every incoming path must go through the successful readiness check or the
matching state dispatch and restore. Field names do not prove this.
Unrecognized lowering is not exempt. Path and lock-depth bounds fail
conservatively rather than assuming ownership or release.

## Alternatives Considered

- **Relying solely on `gsc` compile-time diagnostics (`GS0575`, `GS0275`):**
  Rejected because `gsc 0.6.85` does not run Roslyn analyzers and does not
  prevent discarded `Task.Run` spawns, synchronous blocking waits, polling
  loops, or manual `Monitor.Enter` / `ReaderWriterLockSlim` / `SpinLock` calls
  held across `await`.
- **Blocking synchronously inside `OwnedTaskScope.Dispose()` or running
  synchronous `CancellationTokenSource.Cancel()`:** Rejected because
  synchronous waits violate the no-blocking-wait invariant and synchronous
  cancellation callbacks can stall callers or bypass shutdown timeout budgets.

## Consequences

- The concurrency primitives live in `Galaxy.Base`, so they add no surface to
  the reviewed Core exposure allowlist.
- All product assemblies currently pass with an empty
  `async-blocking-allowlist.txt`.
- Any future exception for bounded one-shot blocking work must add a reviewed,
  sorted, LF-terminated allowlist entry scoped to the
  exact caller overload signature and exact call target signature with a
  rationale, and remove it once the call is eliminated.
- Isolated negative fixtures under `test/Fixtures/Architecture/` verify both
  compile-time `GS0575` enforcement and all four IL gates without polluting
  `Galaxy.slnx`.
