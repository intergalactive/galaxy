# ADR-0019: .NET Conformance Driver Shell

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

The [runner](0013-conformance-scenario-format-and-runner.md) must drive a
real process and the [scripted peer](0016-scripted-peer-and-wire-tier.md)
before the .NET SDK has public methods. A raw client must not pass as an SDK
implementation. Future SDK work should add operations, not reimplement
protocol framing, cancellation or callback behavior.

## Decision

Use one [executable assembly](../../conformance/drivers/dotnet/Program.gs)
with a reusable `DriverShell`. Its entry point accepts exactly
`--conformance-protocol 1`. Invalid invocations print usage on stderr and
return 2. The runner and driver use the same [line codec](../../conformance/protocol/Protocol.gs):
strict UTF-8, one compact JSON value per line, no reflection-based JSON,
and one writer gate covering the whole line and flush. Use `JsonElement`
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
`await`. At EOF cancel outstanding operations and bound their drain.

Bind a [behavior interpreter](../../conformance/drivers/dotnet/CallbackBehaviorInterpreter.gs)
per handler. Report `callback` once per invocation, including throws. Select
nested `sequence` positions before waiting, repeating the final item. Use
`TimeProvider.System` for `delayMs` in the executable and a manual clock in
tests. `waitForCancel` additionally reports `callback.cancelled`. Distinguish
a JSON `return` from permission-only `noResult` and from a session-local
`store: "memory"` provider. Validate nested behaviors against the same
restrictions as the [scenario schema](../../conformance/schema/scenario.schema.json).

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
`ProcessStartInfo`, reuses the peer's Content-Length codec, drains stderr,
and closes or kills and reaps the child on stop or EOF. Each process owns its
streams, stderr drain, reply pump and request IDs. Cancellation queues
`$/cancelRequest` without interrupting a frame; the pump discards a late
reply only for a cancelled ID. Stop detaches the old instance before waiting,
so a restart cannot redirect its drain to a new process. The fixture exercises
the [trivial wire scenario](../../conformance/selftest/scenarios/selftest-001.json)
and interleavings without adding SDK coverage.
The [integration tests](../../test/Galaxy.Conformance.Tests/DotnetDriverTests.gs)
check JIT execution and JUnit output, including shutdown without a stop step.
The [wire CI job](../../.github/workflows/ci.yml) publishes the driver,
fixture, runner and peer with full-trim NativeAOT and runs that scenario
again. SDK-specific methods, errors and runtime replay remain separate work.
