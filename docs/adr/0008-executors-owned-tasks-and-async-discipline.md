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

## Decision

1. **Owned Background Tasks (`Galaxy.Base.Concurrency.OwnedTaskScope`):**
   - Background tasks spawned on the ThreadPool belong to an `OwnedTaskScope`
     (`IAsyncDisposable`, `IDisposable`).
   - `Spawn(Func[CancellationToken, Task])` and generic `Spawn[T](Func[CancellationToken, Task[T]])`
     register ownership before scheduling work and link the scope token with any
     caller-supplied `CancellationToken`.
   - Once `RequestShutdown()`, `ShutdownAsync`, `DisposeAsync`, or `Dispose`
     starts, all subsequent `Spawn` calls throw `ObjectDisposedException`.
   - Disposal, shutdown, and cancellation ownership latch atomically under a
     single lock so `CancellationTokenSource` is never disposed before
     cancellation triggers and completes.
   - `ShutdownAsync(TimeSpan? timeout = nil)` and `DisposeAsync()` establish any
     finite `TimeProvider` deadline before triggering asynchronous cancellation
     (`CancelAsync`), apply the single remaining budget across both cancellation
     callbacks and task drain, and treat an expired timeout irrevocably (late
     completion never erases a `TimeoutException`).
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
   - Every solution product assembly (`Galaxy.Base`, `Galaxy.Runtime.Core`,
     `Galaxy.Runtime`, `galaxy-runtime`, `galaxy`) must pass four compiled IL
     gates:
     1. **No discarded `Task`/`ValueTask`/`OwnedTaskHandle`:** Tracks task/handle
        productions (including `Task.Run`, `TaskFactory.StartNew`,
        `OwnedTaskScope.Spawn`, concrete generic returns such as `Func<Task>`
        and generic `Invoke<Task>`, and `newobj ValueTask`) across stack
        operations, locals, and hoisted async state-machine fields, rejecting
        popped, unconsumed, or overwritten-before-consumption tasks in both sync
        and `async` methods.
     2. **No blocking waits outside a signature-scoped allowlist:** Rejects
        `Task.Wait`, `Task.WaitAll`, `Task.WaitAny`, `Task<T>.get_Result`,
        `ValueTask<T>.get_Result`, explicit `*Awaiter.GetResult` across all
        blocks and exception handlers (`catch`/`finally`/`fault`/`filter`,
        exempting only proven compiler-generated `await` resume paths), and
        `Thread.Sleep` unless the exact
        `<Assembly>|<TypeName>|<MethodName><Signature>|<TargetType>::<TargetMethod><TargetSignature>|<Rationale>`
        entry is listed in
        [`async-blocking-allowlist.txt`](../../test/Galaxy.Architecture.Tests/async-blocking-allowlist.txt).
        Stale allowlist entries fail the gate.
     3. **No polling loops outside the allowlist:** Tarjan SCC cycle detection
        rejects control-flow loops that poll `Task`/`ValueTask` readiness or
        status (`IsCompleted`, `IsCompletedSuccessfully`, `IsCanceled`,
        `IsFaulted`, `Status`), invoke `Thread.SpinWait`/`Thread.Yield`/
        `SpinWait.SpinOnce`, or tight-spin on `CancellationToken.IsCancellationRequested`.
     4. **No sync lock held across `await`:** `gsc 0.6.85` rejects `await`
        inside `lock` at compile time with `GS0575` (verified by an isolated
        compile-failure fixture). In addition, CFG dataflow analysis over every
        `IAsyncStateMachine.MoveNext()` simulates actual `finally` handler
        control flow (catching conditional releases and acquisitions inside
        `finally`), uses a sticky overflow top element so deep nesting can never
        lose acquisitions, and rejects `Monitor`, `ReaderWriterLockSlim`,
        `SpinLock`, and `System.Threading.Lock` acquisitions held at any
        `AwaitUnsafeOnCompleted` / `AwaitOnCompleted` suspension point.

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

- All five product assemblies currently pass with an empty
  `async-blocking-allowlist.txt`.
- Any future product code requiring a bounded one-shot blocking wait or polling
  loop must add a reviewed, sorted, LF-terminated allowlist entry scoped to the
  exact caller overload signature and exact call target signature with a
  rationale, and remove it once the call is eliminated.
- Isolated negative fixtures under `test/Fixtures/Architecture/` verify both
  compile-time `GS0575` enforcement and all four IL gates without polluting
  `Galaxy.slnx`.
