# ADR-0016: Scripted Peer and Wire-Tier Conformance Harness

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

Wire-tier SDK conformance scenarios must deterministically exercise protocol
ordering, cancellation, transport drops, process restarts, and error handling
without injecting test hooks into `galaxy-runtime`. Every frame exchanged in
either direction must conform to the protocol contract in `api.schema.json` so
neither an SDK nor a scripted scenario can silently drift from the schema.

## Decision

Add [`galaxy-conformance-peer`](../../conformance/peer/Galaxy.Conformance.Peer.gsproj)
under `conformance/peer/`, referencing `Galaxy.Contracts` and
`Galaxy.Conformance.Patterns`, and built with the repository's trim and
NativeAOT analyzer rules (`JsonSerializerIsReflectionEnabledByDefault=false`).

### Framing and PeerScript Execution

- Speak stdio JSON-RPC 2.0 with `Content-Length: N\r\n\r\n` framing via a
  minimal test-only codec (`ContentLengthCodec.gs`) until shared runtime framing
  replaces it in P02.02. Support 1,000-level JSON nesting, 64 KiB header cap,
  16 MiB test-only maximum body cap with incremental chunked body reads (no
  upfront allocation of declared length), and strict UTF-8 decoding.
- Match runtime decoding: repair unpaired surrogate escapes for typed wire and
  NDJSON reads while retaining original JSON-RPC ID tokens for replies.
- Execute every `PeerScript` entry in order: `expect`, `anyOrder`, `reply`,
  `send`, `expectResponse`, `expectCancel`, `wait` (`ms`
  or `step`), `stderr`, `stdout`, `closeTransport`, `exit`, and `quiet`.
- `anyOrder` filters candidate frames by method, shape and literals, then
  matches in declaration order so references can use earlier captures even
  when frames arrive in reverse order. It commits aliases and captures only
  after finding a complete assignment. Groups allow up to 256 expectations
  and 100,000 search visits.
- Register client wire request IDs as frames are decoded, separately from
  script aliases. Reject duplicate IDs while the first reply is in flight.
  Permit reuse after the reply write completes. Canonicalize numeric IDs as
  exact integers (e.g. `1`, `1.0`, and `1e0`), distinct from strings.
- Before succeeding on `closeTransport` or `exit`, the reader drains both its
  buffered bytes and a snapshot of bytes already readable on stdin. Unexpected
  frames, including a partial frame at the cutoff, fail the script without waiting
  for more input.
- Extend [`PatternMatcher`](../../conformance/patterns/Patterns.gs) with
  `Materialize` to resolve `$ref:<name>` into outbound `reply` and `send`
  payloads literally while preserving lossless numbers and key order, and
  rejecting unbound references or non-concrete pattern tokens (`$any`,
  `$capture:*`).
- At a `quiet { ms }` deadline, the native reader drains a snapshot of readable
  stdin before reporting success. It retains partial frames for subsequent
  `expect` entries without sealing stdin. Terminal framing errors wake step
  waits and report the original diagnostic.
- Resolve method payload schemas by JSON Pointer against the complete API
  schema. Normalize exact integer spellings only in schema-evaluation copies,
  retaining the original tokens for forwarding and replies.
- Close both native pipe endpoints and any duplicate descriptors on
  `closeTransport`, so clients see EOF on reads and a broken pipe on writes
  while the peer remains alive for subsequent `stderr`, `wait`, or `exit`.
- Keep `stdout` to one unframed line without CR, LF, or framing headers
  (`Content-Length` and `Content-Type`, case-insensitive). Only validated
  JSON-RPC writes may emit frames. If a blocked pipe prevents the normal
  timeout, teardown, or error reporting from completing, the peer watchdog
  terminates with exit code 124. Record a failure verdict before writing its
  diagnostic when possible.
- When a script completes without an explicit `exit` and the transport is still
  open, wait for clean stdin EOF and fail if any unexpected trailing frame
  arrives. Accept and ignore standard `galaxy-runtime` launch flags so real SDK
  launchers can spawn the peer directly as their runtime executable.

### Bidirectional Schema Validation

- Load `api.schema.json` from the embedded `Galaxy.Contracts` bundle by default;
  accept `--schema-bundle <path>` exclusively for suite self-tests.
- Validate every JSON-RPC frame in both directions (client to peer and peer to
  client) against `api.schema.json` using `JsonSchema.Net` draft 2019-09
  evaluators with shared `definitions` / `$defs`:
  - enforce JSON-RPC 2.0 envelope rules (`jsonrpc: "2.0"`, no array batches,
    valid string or integer request IDs, exclusive `result` or `error`);
  - enforce direction-aware method existence (`server`/`session` for client to
    peer; `clientSession`/`clientGlobal` for peer to client) and notification
    vs. request form;
  - validate `params`, `result`, `JsonRpcError`, and protocol-level
    `$/cancelRequest` notifications in both directions;
  - validate outbound scripted `reply` and `send` frames before writing so
    schema-invalid scripted responses fail the scenario immediately.

### Runner Coordination: Incarnations and `wait { step }`

- For wire-tier scenarios, [`PeerRunSession`](../../conformance/runner/PeerCoordination.gs)
  prepares a private per-run coordination directory outside `dataDirectory`,
  writes the normalized `{"incarnations": [...]}` script, and injects the peer
  `path` and `args` into `client.new` (`connection`) for owned connections.
  Scenario arguments cannot override the harness's coordination flags; the peer
  also rejects duplicate coordination options. A supplied non-object
  `connection` is passed unchanged so the driver can reject it.
- Each launch of `galaxy-conformance-peer` atomically claims the next 0-based
  incarnation index from `<state-file>.incarnation` using cross-process
  exclusive file locking and runs that incarnation's script.
- As each step outcome arrives from the driver, the runner appends one flushed
  NDJSON line `{"step": "<id>", "outcome": ...}` to the state file. The peer
  tails complete newline-terminated lines for `wait { step }` using
  `FileSystemWatcher` plus a bounded async timeout on `TimeProvider` (avoiding
  busy loops), cancels cleanly if peer stdin disconnects outside
  `closeTransport` or the peer's bounded run timeout expires, and terminates
  cleanly on the runner's terminal `{"eof": true}` sentinel.
  The executable uses system time for the run deadline. Tests exercise native
  stdin EOF with a longer peer deadline than the test's hang guard, and advance
  a manual clock to verify the run deadline separately.
- Each incarnation records its verdict (`started`, `ok`, or `failed`) in its
  own per-incarnation file `<state-file>.verdicts/incarnation-<n>.verdict.json`
  written atomically via temp file + flush + move so concurrent incarnations
  cannot overwrite each other. The runner records step outcomes before signaling
  their end. If the driver exits early, its drained stdout remains readable
  while the runner settles pending steps. If a descendant holds stdout after
  that exit, the runner waits at most five seconds for it before ending the
  observations as incomplete output, so it can still signal peer EOF; once
  the runner has signaled EOF and stopped the driver, the post-termination
  drain decides instead. A failed output pump is still a
  cleanup error after this early EOF. During teardown, launched peers have
  time to publish their verdicts and exit naturally within the remaining
  five-minute execution budget. If the tree stalls, the runner falls back to
  bounded containment cleanup. It checks the driver's exit status again after
  the grace wait, before sending termination signals, so a failed graceful
  shutdown cannot pass. The runner polls for terminal verdicts from before
  the peer can launch and records when it first sees each one using its own
  monotonic clock. A verdict first seen after the deadline fails the scenario.
  A verdict already observed on time stays on time even if teardown runs late.
  After cleanup, the runner verifies that no
  incarnation failed or crashed and that every expected incarnation ran,
  surfacing peer failures in JUnit XML using fixed categories and never copying
  exception messages or other peer-provided text from verdict records.
  An omitted `peer` and `peer: []` both define one optional empty incarnation.
- Running any selected, unskipped wire-tier scenario with a non-empty `peer`
  script requires `--peer` and fails explicitly if omitted.

### Suite Self-Test Isolation and CI

- Isolate the raw JSON-RPC self-test driver (`galaxy-conformance-selftest-driver`),
  fixture schema bundle (`conformance/selftest/schema/bundle.json`), and
  self-test scenarios (`conformance/selftest/scenarios/`) strictly under
  `conformance/selftest/`. Invoke them via `Galaxy.Conformance.Runner selftest`;
  never register them in `conformance/manifests/` or `conformance/coverage/`.
  The self-test driver settles pending calls on transport loss, but does not
  spawn a replacement until it has observed the prior process exit. Once
  recovery is exhausted, new calls report `recoveryFailed`. A pending step can
  receive a cancellation during recovery; the driver sends it after the request
  and only on the connection that owns that request.
- The [Wire conformance job in CI](../../.github/workflows/ci.yml) runs on
  `ubuntu-24.04` using executables from the Linux product build.
  It runs `validate` and `selftest` only on pushes to `main` and pull requests
  touching `schema/`, `conformance/` (including `conformance/peer/`), or
  `src/Galaxy.Sdk*/`, excluding documentation. The CI gate requires it
  when selected, so unrelated changes allocate no wire runner and the 8-RID
  publish matrix is unchanged.

The runner launches the self-test driver under the same
[launch-time containment](0040-launch-time-process-containment.md) as SDK
drivers. The self-test driver owns and joins its peer pumps and pending RPC
tasks. Each peer pump is the sole process-exit observer. `client.stop` closes
peer stdin and joins the pump so the peer can write its verdict and exit
naturally. The runner's containment deadline guards hangs; a separate
driver timer does not interrupt normal peer shutdown. Both executables are
included in the compiled async-discipline gates.
To run the suite locally after a Release build:

```bash
dotnet run --project conformance/runner -c Release --no-build -- selftest \
  --driver conformance/selftest/bin/Release/net11.0/galaxy-conformance-selftest-driver \
  --peer conformance/peer/bin/Release/net11.0/galaxy-conformance-peer \
  --junit artifacts/conformance-wire-selftest.xml
```

## Alternatives Considered

- **Mocking the transport inside the runner:** Would bypass real Content-Length
  framing, stdio process lifecycle, `closeTransport` EOF semantics, and
  multi-process incarnation respawns.
- **Polling the state file in a tight loop:** Wastes CPU and adds flakiness
  under CI load compared to `FileSystemWatcher` combined with a bounded async
  wait.
- **Adding self-test scenarios to `conformance/scenarios/`:** Would pollute
  SDK manifests and coverage fragments with non-SDK fixture coverage.

## Consequences

- `galaxy-conformance-peer`, `galaxy-conformance-selftest-driver`, and
  `Galaxy.Conformance.Runner` all publish with full-trim NativeAOT and zero
  `IL2xxx`/`IL3xxx` warnings.
- P01.17 (.NET conformance driver shell) can plug directly into `ScenarioRunner`
  and `galaxy-conformance-peer` through the wire-tier `connection.path` and
  `connection.args` contract.
- P02.02 will replace the test-only Content-Length codec with the shared
  runtime framing layer.
