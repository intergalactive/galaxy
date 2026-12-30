# ADR-0215: `replay.finish` and the replay report

- **Status:** Accepted
- **Date:** 2026-12-30

## Context

16 §12.5.2 defines the server-scope `replay.finish {}` method. It returns a
`ReplayReport {mode, file, matched, scripted, captured, refused, misses, stale,
unused, written}` and ends a `--replay` run. Galaxy already matched model
requests against a recording ([ADR-0190](0190-runtime-conformance-a0.md)), but
it had no way to read the outcome. The runtime-tier runner could not tell a
scenario that used its whole recording from one that left replies unused.

[#683](https://github.com/intergalactive/galaxy/issues/683) settled two field
meanings from 16 §12.5.2. `misses[].messages` is an integer: the number of
normalized request messages, not the message bodies. `unused` counts the
distinct recorded reply positions that no call used, not conversations.
[#756](https://github.com/intergalactive/galaxy/issues/756) settled the
remaining report points that the spec leaves open; the Decision below follows
both issues.

## Decision

**Wire surface.** `api.schema.json` adds `replay.finish` (stable, feature
`replay`) with `ReplayReport`, `ReplayMiss`, `ReplayClosest` and
`ReplayStale`. SchemaGen generates the DTOs and `ServerRpcProxy`. The SDK adds
`GalaxyClient.FinishReplayAsync`. `ReplayClosest.expected` and `actual` are
untyped JSON.

**Feature gating.** Only a `--replay` runtime installs `replay.finish`. Any
other runtime declares the method leaf-provided, so the router leaves `replay`
out of `connect.features` and answers `-32601`. The SDK checks the feature
before sending and throws `FeatureUnavailableException` (S16-021) without
writing a frame.

**Accounting.** Each `--replay` engine owns one `ModelReplayRun`:

- Each recorded assistant reply is one position, keyed by conversation and
  message index. A conversation that ends in an error or a hold adds one more
  position after its last message.
- Only the selected answer is marked used. A repeated match increments
  `matched` each time but marks its position once. A miss uses no position.
  When those owning slices land, a stale match still uses its recorded
  position, a scripted answer uses none, and a newly captured answer is used
  by the call that captured it (#683).
- `unused` is the position count minus the used set.
- `misses[]` records the session, agent, interaction type, wire, the integer
  message count before adjacent user messages are folded for comparison, and
  the matcher's closest candidate. The matcher redacts both
  the live request and the recording with the process redaction filter before
  it normalizes them. `closest.expected` and `closest.actual` therefore never
  hold a registered secret.
- An empty recording has no candidate, so its misses have no `closest`.
- `closest.actual` may be `null` when the live request ends at the first
  difference, symmetric with `expected` being `null` when the recording ends.
  Whichever message is present is redacted (#756).
- If the matcher cannot normalize the live request, the call is a miss with
  `messages: 0` and no `closest`, so no partial input leaks (#756). Admission
  errors and fail-closed refusals happen before matching and stay what they
  are; they never become misses.
- A request the matcher can normalize but whose reply cannot be rendered (no
  reply renderer for the wire, or the session state is gone) is a miss with
  the live normalized message count and the closest candidate (#683). The
  transport runs a miss-only comparison that never selects an answer, so a
  matched recorded error or hold keeps its single answer for a later
  renderable call.
- `refused` is counted once, when a fail-closed rule actually refuses a call.
  Probing the provider while building a session descriptor does not count.
  Today that rule runs at provider-turn creation for a provider that replay
  does not support. Creating an eligible turn never increments it (#756).
- Until their owning slices land, the report always includes `captured: 0`,
  `written: false`, `scripted: 0` and `stale: []` (#756).

**Finish.** The first `replay.finish` serializes the report once and freezes
it. Later calls return the same bytes. After finish, `ModelClient` fails every
model call with S16-001 before it reaches the transport, in every mode. The
replay proxy and provider-turn creation check the finished state as well, so
later calls change no counter, list or file (#756).

**Runner.** For a runtime-tier scenario with a `recording`, the runner
calls `replay.finish` before the last `client.stop` or `client.forceStop`
step, or after the last step if there is none. The injected step's ID is
unique among the scenario's step IDs. For deferred model RPCs, the runner
waits for either a private `replay.decision` notification correlated by
session and client turn ID or an RPC outcome. Decisions are signaled after
the replay bookkeeping, including for holds, whose RPCs may not complete
until the client stops. Other pending RPCs are checked after the stop.
The finish step runs before the last stop because the runtime is gone after
it. If an earlier step fails, the runner still attempts finish without
replacing the original failure. The runner checks the event goldens before
the report, even when the finish RPC returns an error. It fails the scenario
if `misses` is non-empty or `unused` is not zero (#683, #756). `replay-001` and
`replay-002` use the dedicated `a0-anthropic.galaxy-replay.yaml`, which holds
only the system-bearing conversation their single turn uses. Matching is not
weakened to fit the obsolete system-less fixture (#756). The SDK harness
keeps its own §12.5.7 rules: misses fail, staleness follows the configured
policy, and `unused` alone is not a failure.

## Alternatives Considered

- **Count unused conversations.** This is simpler, but a conversation whose
  first reply alone is used would look fully covered. #683 rejected it.
- **Report message bodies in `misses[].messages`.** This duplicates the
  closest candidate and risks leaking request content. #683 kept the integer.
- **Keep `replay-001` and `replay-002` on the shared one-turn recording.**
  That recording also holds a conversation without system blocks for
  in-process tests, which the real runtime never sends. Each scenario would
  always report one unused reply.

## Consequences

- A runtime-tier scenario now fails when it leaves a recorded reply unused, so
  each recording must hold only the replies its scenario uses.
- A test can read exact replay coverage through the SDK or the raw RPC.
- Post-finish model calls never reach the replay transport, so they cannot
  change the report.
- Writing files, the finish size limit and write-failure rows remain future
  work, as does `replay.scripts.*`.
