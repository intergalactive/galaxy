# ADR-0006: Executors, Owned Tasks, and Compiled Async-Discipline Gates

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

Background tasks that outlive their owning scope, foreign callbacks or blocking
I/O loops that starve the .NET ThreadPool, synchronous blocking waits inside
async call paths, and thread-affine synchronization locks held across `await`
cause deadlocks, shutdown races, and unobserved exceptions. As established in
[ADR-0001](0001-dotnet-11-and-gsharp-toolchain.md) and
[ADR-0005](0005-layering-exposure-and-seam-registry.md), G# builds do not run
Roslyn `DiagnosticAnalyzer`s during `dotnet build`, so concurrency discipline
must be enforced through explicit runtime primitives plus compiled IL checks.

## Decision

1. **Owned Background Tasks (`Galaxy.Base.Concurrency.OwnedTaskScope`):**
   - Background tasks spawned on the ThreadPool belong to an `OwnedTaskScope`
     (`IAsyncDisposable`, `IDisposable`).
   - `Spawn(Func[CancellationToken, Task])` and generic `Spawn[T](Func[CancellationToken, Task[T]])`
     register ownership before scheduling work and link the scope token with any
     caller-supplied `CancellationToken`.
   - Once shutdown starts (`ShutdownAsync`, `DisposeAsync`, or `Dispose`), all
     subsequent `Spawn` calls throw `ObjectDisposedException`.
   - `ShutdownAsync(TimeSpan? timeout = nil)` and `DisposeAsync()` latch
     shutdown, cancel the scope token, and await all owned tasks before
     returning. Finite shutdown timeout budgets use the injected `TimeProvider`
     (never wall-clock sleeps) and throw `TimeoutException` if tasks remain
     active when the budget expires.
   - Synchronous `Dispose()` latches shutdown, signals cancellation, rejects new
     spawns, and defers `CancellationTokenSource` disposal until in-flight tasks
     exit without blocking the calling thread.
   - Unhandled task faults are recorded in `GetFaults()`, preserved on
     `OwnedTaskHandle.Completion` / `Fault`, and pre-observed so unawaited
     handles never trigger `TaskScheduler.UnobservedTaskException`.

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
     IL bytecode decoder (`ILDecoder`) and generic-aware call/type resolver
     (`UninstantiatedTypeNames`).
   - Every solution product assembly (`Galaxy.Base`, `Galaxy.Runtime.Core`,
     `Galaxy.Runtime`, `galaxy-runtime`, `galaxy`) must pass three compiled IL
     gates:
     1. **No discarded `Task`/`ValueTask`/`OwnedTaskHandle`:** Rejects calls to
        `Task.Run`, `TaskFactory.StartNew`, `OwnedTaskScope.Spawn`, and any
        `Task`/`ValueTask`/`OwnedTaskHandle`-returning method whose result is
        popped (`ILOpCode.Pop`) or stored to an unread local.
     2. **No blocking waits outside an explicit allowlist:** Rejects calls to
        `Task.Wait`, `Task.WaitAll`, `Task.WaitAny`, `Task<T>.get_Result`,
        `ValueTask<T>.get_Result`, explicit `*Awaiter.GetResult` (while
        permitting compiler-generated `await` resume paths), and `Thread.Sleep`
        unless the exact `(Assembly, TypeName, MethodName)` site is listed with
        a non-empty rationale in
        [`async-blocking-allowlist.txt`](../../test/Galaxy.Architecture.Tests/async-blocking-allowlist.txt).
        Stale allowlist entries fail the gate.
     3. **No sync lock held across `await`:** `gsc 0.6.85` rejects `await`
        inside `lock` at compile time with `GS0575` (verified by an isolated
        compile-failure fixture). In addition, an IL control-flow analysis over
        every `IAsyncStateMachine.MoveNext()` rejects manual `Monitor.Enter`,
        `Monitor.TryEnter`, `ReaderWriterLockSlim.Enter*`, `SpinLock.Enter`, and
        `System.Threading.Lock.Enter*` acquisitions whose matching exit is
        missing before an async suspension (`AwaitUnsafeOnCompleted` /
        `AwaitOnCompleted`).

## Alternatives Considered

- **Relying solely on `gsc` compile-time diagnostics (`GS0575`, `GS0275`):**
  Rejected because `gsc 0.6.85` does not run Roslyn analyzers and does not
  prevent discarded `Task.Run` spawns, synchronous blocking waits (`task.Wait`,
  `task.Result`, `Thread.Sleep`, split `ValueTaskAwaiter.GetResult`), or manual
  `Monitor.Enter` / `ReaderWriterLockSlim` / `SpinLock` calls held across
  `await`.
- **Blocking synchronously inside `OwnedTaskScope.Dispose()`:** Rejected
  because synchronous `.GetAwaiter().GetResult()` violates the no-blocking-wait
  invariant and can deadlock under constrained contexts or manual clocks.

## Consequences

- All five product assemblies currently pass with an empty
  `async-blocking-allowlist.txt`.
- Any future product code requiring a bounded one-shot blocking wait must add
  a reviewed, sorted, LF-terminated allowlist entry with rationale and remove it
  once the call is eliminated.
- Isolated negative fixtures under `test/Fixtures/Architecture/` verify both
  compile-time `GS0575` enforcement and all three IL gates without polluting
  `Galaxy.slnx`.
