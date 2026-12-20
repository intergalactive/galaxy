# ADR-0025: .NET Conformance Driver Shell

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

The [runner](0013-conformance-scenario-format-and-runner.md) must drive a
real process and the [scripted peer](0016-scripted-peer-and-wire-tier.md)
before the .NET SDK has public methods on this base. A raw client must not pass as an SDK
implementation. Future SDK work should add operations, not reimplement
protocol framing, cancellation or callback behavior.

## Decision

Use one [executable assembly](../../conformance/drivers/dotnet/Program.gs)
with a reusable `DriverShell`. Its entry point accepts exactly
`--conformance-protocol 1`. Invalid invocations print usage on stderr and
return 2. Extract the runner's [line codec](../../conformance/protocol/Protocol.gs)
so both sides use strict UTF-8 and one compact JSON value per line, with no
reflection-based JSON. Typed reads use the scripted peer's unpaired-surrogate
repair. The driver's writer gate covers the whole line and
flush. Use `JsonElement`
and `Utf8JsonWriter` to preserve nulls, key order and large integers.

Register public SDK adapters and typed exception projections on each shell
before reading commands. `OpRegistry` receives the runner's merged logical
arguments and a per-step token. `ErrorKindMapper` recognizes cancellation and
timeouts today; SDK slices register their own types, optionally extracting
`code` and `problems`. Validate registrations against the runner's matchable
kinds. Unknown operations and unmapped exceptions produce `other`, which
never matches. Look up the exception's concrete type first, then walk its
base classes. A new registration replaces only a rule for the same type.

Validate each input line before invoking any operation. An invalid command
produces one `other` error, then reading continues. Use `step: ""` when the
line has no usable ID (including invalid JSON); valid IDs cannot be empty or
blank. Reserve every usable ID for the whole run, even on a rejected command,
so a duplicate cannot repeat a side effect.

Dispatch commands in input order. A synchronous command finishes and flushes
its observation before the next dispatch. `async` lets later steps proceed;
the runner correlates their outcomes by ID. Never block a later synchronous
step or notification behind an unfinished async operation: the runner may
need that observation before it sends `cancel`. The driver cancels the named
token, not the whole session. Retire each step and dispose its token source
as soon as both the operation and any cancellation callbacks have finished.
Only the ID remains for duplicate detection. The runner owns `observe` and
`await`. A separate reader notices EOF even when a synchronous step blocks
with commands already queued. Cancel the blocked step and finish its outcome
before dispatching the queue; cancel and drain any remaining background steps
once the queue is empty.
The runner remains the process-tree owner under
[ADR-0040](0040-launch-time-process-containment.md).

Bind a [behavior interpreter](../../conformance/drivers/dotnet/CallbackBehaviorInterpreter.gs)
per handler. Report `callback` once per invocation, including throws. Select
nested `sequence` positions before waiting, repeating the final item. Use
`TimeProvider.System` for `delayMs` in the executable and a manual clock in
tests. A selected `waitForCancel` reports `callback.cancelled` even if
cancellation interrupts an enclosing delay. Distinguish
a JSON `return` from permission-only `noResult` and from a session-local
`store: "memory"` provider. Validate nested behaviors against the same
restrictions as the [scenario schema](../../conformance/schema/scenario.schema.json).

The contract does not define a malformed command envelope, ordering of
overlapping async outcomes, or the cursor semantics of a sequence inside a
delay. The shell reports malformed commands as `other`, flushes synchronous
results in dispatch order, and reserves nested sequence positions in
invocation order before any delay. The memory behavior supplies local
backing state; the SDK slice will bind it to the public provider interface.

## Alternatives Considered

- Registering fixture operations in the SDK executable would give a false
  conformance result. Keep its table empty until the SDK adapters land.
- Matching exception type names or reflecting over payloads would hide
  refactoring errors and require metadata under full trimming.
- Launching the peer in the runner would bypass the connection options and
  the client's responsibility for process shutdown.

## Consequences

The [fixture host](../../test/Fixtures/DotnetDriver/Program.gs) calls the
same shell entry point with test registrations. Its client uses
`WireConnection` to pass `connection.path` and each argument unchanged to
`ProcessStartInfo`, reuses the peer's Content-Length codec, and owns all three
redirected streams. An explicit stop closes stdin and waits for process
exit and both read pumps within the runner's step deadline. Normal driver EOF
also closes peer stdin and waits for script completion under the runner's
containment deadline. A nonzero exit can be scripted; the runner checks the
recorded peer verdict rather than the process exit code. Cancellation or
driver failure forces cleanup and never returns a successful stop outcome.
Each process owns its stderr drain, reply pump and request IDs. Cancellation queues
`$/cancelRequest` without interrupting a frame; the pump discards a late
reply only for a cancelled ID, including while shutdown drains replies.
Malformed frames and unsolicited replies fail shutdown even when no RPC is
pending. A read-pump fault interrupts the process-exit wait and triggers
forced cleanup without hiding the fault. Stop detaches the old instance
before waiting, so a restart cannot redirect its drain to a new process. The fixture exercises
the [trivial wire scenario](../../conformance/selftest/scenarios/selftest-001.json)
and interleavings without adding SDK coverage.
The [integration tests](../../test/Galaxy.Conformance.Tests/DotnetDriverTests.gs)
check JIT execution and JUnit output.
The [product CI matrix](../../.github/workflows/ci.yml) runs the driver and
callback tests. The Wire conformance job uses the Linux product build
for its CLI self-test, without an additional build or NativeAOT publish.
SDK-specific methods, errors and runtime replay remain separate work.
