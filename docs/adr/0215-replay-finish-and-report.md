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
- `unused` is the position count minus the used set.
- `misses[]` records the session, agent, interaction type, wire, the integer
  message count and the matcher's closest candidate. The matcher redacts both
  the live request and the recording with the process redaction filter before
  it normalizes them. `closest.expected` and `closest.actual` therefore never
  hold a registered secret.
- An empty recording has no candidate, so its misses have no `closest`.
- A call that cannot be rendered is still a miss with the live normalized
  message count, as #683 requires. This covers a wire with no reply renderer
  and a matched reply whose render fails because the session state is gone.
  The transport runs a miss-only comparison that counts the messages and finds
  the closest candidate but never selects an answer. A matched recorded error
  or hold therefore keeps its single answer for a later renderable call.
- `refused` counts provider turns refused because replay does not support the
  provider.

**Finish.** The first `replay.finish` serializes the report once and freezes
it. Later calls return the same bytes. After finish, `ModelClient` fails every
model call with S16-001 before it reaches the transport, in every mode. The
replay proxy and provider-turn creation check the finished state as well.

**Runner.** For a runtime-tier scenario with a `recording`, the runner
calls `replay.finish` before the last `client.stop` or `client.forceStop`
step, or after the last step if there is none. The injected step's ID is
unique among the scenario's step IDs. After the event-golden checks, the
runner fails the scenario if `misses` is non-empty or `unused` is not zero.
`replay-001` and `replay-002` now use `a0-anthropic.galaxy-replay.yaml`, which
holds only the conversation that their single turn uses. The SDK harness keeps its own §12.5.7
rules: misses fail, staleness follows the configured policy, and `unused`
alone is not a failure.

### Interim choices

These are conservative choices where the spec is silent. Each is marked
interim and may change when the spec settles it.

- **Interim:** `closest.actual` is JSON `null` when the live request ends
  before the closest position. The spec shows `expected` as null at the end
  of a recording, but says nothing about `actual`.
- **Interim:** model calls after `replay.finish` fail but do not change the
  frozen report.
- **Interim:** `refused` is counted when a provider turn is created, before
  any request is sent.
- **Interim:** in record modes, `captured` stays `0` and `written` stays
  `false` until file writing lands. `scripted` stays `0` until
  `replay.scripts.*` lands, and `stale` stays empty until staleness checks
  land.
- **Interim:** the runner calls `replay.finish` before the last stop step
  because the runtime is gone after it. It checks the report after the event
  goldens so that a request change still reports the golden diff first.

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
