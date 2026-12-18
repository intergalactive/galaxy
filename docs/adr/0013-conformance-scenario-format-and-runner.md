# ADR-0013: Conformance Scenario Format and Runner

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

The .NET, Python and TypeScript SDKs need one behavioral contract. A driver
exercises its public SDK, not its own copy of assertions. A runner must detect
incorrect order, timing and errors without concealing failures through retries.
The suite is test infrastructure, not a runtime dependency.

## Decision

Keep the suite under [`conformance/`](../../conformance/). One
[scenario](../../conformance/scenarios/options/options-001.json) lives at
`scenarios/<area>/<area>-<nnn>.json`. Keep withdrawn IDs in
[`retired-ids.json`](../../conformance/retired-ids.json) forever. Use `wire`
with an optional `peer` script or `runtime` with an optional `golden` sequence
and `recording`. A recording is an existing filename in `recordings/`, not a
path or link; conventionally it is `<id>.galaxy-replay.yaml`.

Validate actual instances against the draft 2019-09 [scenario](../../conformance/schema/scenario.schema.json)
and [manifest](../../conformance/schema/manifest.schema.json) schemas with
JsonSchema.Net. Use `JsonElement` throughout, disable reflection-based
serialization, and build the harness with the same trim and NativeAOT settings
as tools. Peer entries are single-key objects such as
`{"expect":{"method":"connect","as":"c"}}`. Callback arguments are data,
including delays and sequences, never executable snippets.

The [tables](../../conformance/spec-tables.json) record the 15 areas and
sections (§12.6), deferred parity rows (§16.2) and declared divergences
(§16.3). Names are the displayed table labels, including section numbers.
Each `manifests/<sdk>.json` contains `skip` entries with `id`, `feature` and
`reason`. Only `later` or `not planned` in **that SDK's column** permits a
skip; e.g. `inprocess (§5.5)` is deferred for Python, not .NET. `expectFor`
replaces the default expectation only for a declared SDK/row combination:

```json
{
  "op": "await",
  "args": { "step": "call" },
  "expect": { "result": "$any" },
  "expectFor": {
    "python": {
      "divergence": "Cancelling a call (§5.1)",
      "expect": { "error": { "kind": "cancelled" } }
    }
  }
}
```

Generate [`coverage.json`](../../conformance/coverage.json) from `covers`,
including empty sections. A subsection also covers its parent. Sort sections
and IDs ordinally, deduplicate IDs and emit UTF-8 with LF. The solution test
checks the committed bytes in CI. `validate --write-coverage` is the explicit
update path. Missing required sections are report-only until the three-SDK
gate in P12; `--strict-coverage` enables that failure now.

### Execution

Launch a fresh `<driver> --conformance-protocol 1` per non-skipped scenario
through [ADR-0040](0040-launch-time-process-containment.md). The caller supplies
an immutable supervisor command. The CLI reuses its current apphost or native
executable, or the current `dotnet` executable with the runner DLL when
invoked as `dotnet <runner.dll>`. An unstartable supervisor or one that exits
before connecting its control pipe fails startup immediately. The
supervisor owns driver descendants from launch, even if the driver exits
before them or they hold its redirected pipes open. A Windows Job Object
and a Linux per-launch subreaper provide retained ownership; macOS
best-effort tracking is reported as an advisory, not a scenario failure.
The runner merges `client` with `client.new` arguments, fills the private
data directory for owned connections, and sends compact UTF-8 NDJSON commands
with IDs. The duplex transport drains stdout into an ordered queue while
commands are written and discards stderr separately. On an stdin write failure
the runner also reports a root exit code if observed before any teardown signal.
The common child test
harness's one-shot stdin cannot drive interactive steps.

`async` leaves a driver operation pending. The control steps `cancel`, `await`
and `observe` are synchronous. `cancel` names the operation to the driver.
`await` checks its completion once, using its own `expectFor` entry for the
current SDK or its own `expect`. If neither applies, it inherits the
operation's expectation for that SDK. Unawaited calls
are checked before shutdown. Optional error `code` and `problems` fields may
be null or absent unless explicitly expected. A non-null `code` is a JSON
Schema integer with no fixed-width bound and is compared exactly.

`observe` takes expectations only in `args.expect` and consumes notifications
in arrival order, never searching past a mismatch. One injected `TimeProvider`
measures the whole sequence's `withinMs` (default 5,000). The stdout pump stamps
each observation when it queues it; an observation queued before the deadline
counts even if the consumer resumes later. Decimal and exponent spellings of
integral milliseconds are accepted by both schema validation and execution
using the same exact normalization; zero checks only already-buffered
notifications. Tests advance the manual clock, while the
CLI uses system time. Ordinary driver operations have
a five-minute safety budget. An outcome queued at or after the deadline fails
even when it is available to a cancelled read. On successful step completion
the runner closes stdin and allows five seconds for cooperative shutdown and
final observations.
Root exit is tracked independently of pipe EOF and triggers containment
termination. On a step failure, timeout or run cancellation, the owner stops
waiting for root exit and terminates the containment before releasing it.
Cleanup does not use the cancelled scenario token. The output pumps get a
separate bounded drain; a drain timeout cancels them and reports incomplete
output, not EOF. Cleanup failures are reported alongside scenario failures.
Unknown observations, duplicate outcomes and `other` errors fail. Never retry.
Write one JUnit case per scenario, including skips, failure details and
invariant elapsed seconds. Malformed driver diagnostics identify the protocol
problem without echoing driver values. Do not echo payloads or driver stderr
into reports.

The compiled async-discipline gate covers the runner and matcher. The
runner's only suppression is the `BlockingWait` at `body:IL_0046:1` in
`Galaxy.Conformance.<Program>::<Main>$[00;required=1](String[]):Int32`.
This compiler-generated CLR entry point joins the single `Main` task on
the process entry thread, not a pool thread, so it can return the status
only after containment cleanup has finished. The runner does not block on
tasks inside the scenario or containment lifecycles.

The [shared matcher](../../conformance/patterns/Patterns.gs) compares objects
as subsets unless marked `"$exact": true`. Arrays have exact length and order.
Numbers compare by normalized coefficient and arbitrary-precision decimal
exponent, without rounding. `$any` accepts even null. `$capture:name` binds
in pattern order and `$ref:name` compares literal JSON, including nested
objects. Conflicts fail at the capture or reference path without printing
captured property names; only a fully successful match commits bindings.

## Alternatives Considered

Separate per-language assertions would let expectations drift. A second
handwritten schema evaluator could silently diverge from editor validation.
Deserializing numbers into fixed-width numeric types would lose distinctions
needed by framing tests.

## Consequences

The wire peer can reuse the matcher without referencing the runner. Peer
launch, incarnation state and the SDK driver shells follow in P01.16–17.
P02.02 replaces the test-only line codec. Runtime replay and re-recording
follow with the runtime tier. The subprocess in `test/Fixtures/ConformanceDriver`
tests the harness; it is not an SDK or a parity result.
