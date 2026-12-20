# ADR-0018: IDs, State Scopes, and Cancellation Flow

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

One loaded runtime can serve multiple hosts. They share startup registrations,
but not launch configuration, environment, or request state. A caller can
disappear while its work is running on another thread. Returning on cancellation
without waiting for cleanup lets that work race its parent's teardown.

## Decision

- **IDs.** [Base](../../src/Galaxy.Base/Ids/IdTable.gs) advances non-zero
  `uint32` IDs from `MaxValue` to `1`. Registration and collision checks are
  atomic. Core maintains separate strong server and host tables, plus a
  connection counter. Connection `0` denotes both a direct call and failure;
  it is never registered. The connection index holds weak references to
  **connections**, not just engines. Lookup prunes dead entries, and the next
  open after a GC sweeps unqueried keys. Close checks object identity so a
  stale close cannot remove an ID reused after wrap.
- **Ownership.** [RuntimeHost](../../src/Galaxy.Runtime/RuntimeAssembly.gs)
  publishes one [ProcessScope](../../src/Galaxy.Runtime.Core/Scopes/ProcessScope.gs)
  with the already-built [ADR-0005](0005-layering-exposure-and-seam-registry.md)
  registry. Tests construct independent processes with no reset switch. R3
  option 1 applies: no new leaf seam is needed. R5 exposes the constructor and
  frozen hooks, not registry mutation or engine authority. Only the test
  assembly receives friend access.
- **State.** A typed key selects one P7 `SetOnce` cell per owner. Engines own
  the launch configuration, a write-once snapshot of a supplied environment
  map, and the session registry. Snapshot capture from the operating system and
  launch validation remain separate concerns.
- **Attachments are not ownership.** An [engine](../../src/Galaxy.Runtime.Core/Scopes/EngineScope.gs)
  creates sessions independently of connections. A connection owns its requests
  and revocable attachment handles. Closing it cancels its requests and drops
  its attachments, not the sessions. Even the last detach permits later
  reattachment; daemon retention policy belongs to a separate layer. A stale
  handle cannot revoke a newer attachment. Explicit session shutdown removes
  all attachments using the weak index. Engine shutdown closes connections
  and cancels all remaining sessions; async shutdown awaits the connection
  request drains and the bounded session drains. Concurrent async engine
  disposers share the connection drain handles, even after the engine and its
  connections have left the process registries. Engine-created task scopes
  share an ownership identity, including scopes that are already draining.
  Before closing admission, async engine shutdown rejects any caller whose
  logical task ancestry contains that identity.
- **Session cancellation.** A [session](../../src/Galaxy.Runtime.Core/Scopes/SessionScope.gs)
  owns an independent task scope. Its lifetime caller (not an attachment)
  requests asynchronous shutdown through a tracked registration. Nonblocking
  `Unregister()` avoids waiting on an in-progress cancellation callback before
  the session's 30-second teardown budget starts. Synchronous and asynchronous
  disposal revoke attachments and initiate the same drain. The engine retains
  the session until cleanup finishes, even if an asynchronous wait times out.
  Engine shutdown forwards its clock to the session drains. Production uses
  the system clock; tests can hold session cleanup on a manual clock without
  consuming the 30-second budget.
- **Cancellation.** [SchedulerRoot](../../src/Galaxy.Base/Concurrency/SchedulerRoot.gs)
  dispatches and awaits an owned task. Dispatch and spawned children keep
  ambient request context but start with independent P9 lock ownership.
  A scoped caller registration requests
  shutdown on an independent [owned task scope](0008-executors-owned-tasks-and-async-discipline.md).
  `CancelAsync` breaks synchronous cancellation recursion at each hop. Child
  tasks receive distinct linked tokens. The parent's await is not raced against
  cancellation: the owner joins the delegate, children, and cancellation
  callbacks before propagating cancellation. Shutdown signals cancellation before
  a tracked observer samples the clock and arms the
  [P10](0015-concurrency-patterns-p6-to-p10.md) watchdog (30 seconds by default)
  for the full structured join. As with the bounded session drain,
  completion observed exactly at the deadline is on time. An overrun can notify a reporter but
  cannot release the parent, even if the reporter throws. A child cleanup fault
  takes precedence over cancellation and is rethrown with `ExceptionDispatchInfo`,
  preserving its type and payload.
- **Context.** Four independent `AsyncLocal` slots carry the host-event
  isolation ID, permission pre-approval, client request, and program call.
  Immutable frames flow with `ExecutionContext`; disposing a guard restores the
  preceding frame only in that logical flow.

## Correction (2026-12-20)

The reattachment statement above describes only the session scope primitive:
detaching an attachment does not dispose the engine-owned session scope. It
does not promise retention until engine shutdown. Retention policy is handled
in later slices: last-owner detach, connection-close reaping, and the opt-in
ownerless timer. Without ownerless keeping, the last owner leaving closes the
session with `LastOwnerDetached`; the opt-in timer can instead keep it alive
until `OwnerlessTimeout`.

## Alternatives Considered

A shared environment or mutable context object would let sibling hosts or tasks
observe each other's writes. Strong connection references would retain abandoned
connections. Directly chaining linked sources across every scheduler hop would
reintroduce recursive cancellation even after dispatching onto fresh tasks.

## Consequences

The transport must retain live connections and close them explicitly; GC is
only a fallback for stale index entries. [ID tests](../../test/Galaxy.Base.Tests/IdTableTests.gs),
[scope tests](../../test/Galaxy.Base.Tests/RuntimeScopeTests.gs), and
[scheduler tests](../../test/Galaxy.Base.Tests/Concurrency/SchedulerRootTests.gs)
cover wraparound, collection, isolation, cleanup ordering, and fault identity.
