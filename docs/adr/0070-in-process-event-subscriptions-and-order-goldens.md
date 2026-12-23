# ADR-0070: In-process Event Subscriptions and Order Goldens

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

[ADR-0068](0068-session-event-recording-and-publication.md) separates ordered
recording from detached publication. In-process consumers need a bounded
broadcast stream, a way to join historical and live events without racing
emission, and filters for host and autopilot handlers. Tests need to compare
the published order without depending on generated metadata.

## Decision

- Broadcast at recording time. Each subscriber retains the newest 1,024
  events without blocking emitters on reader progress. The next read reports
  the number evicted since the previous lag report; subsequent reads resume
  at the oldest retained event.
- Take a typed subscription's durable snapshot and register its ordered live
  queue under the recording gate. The live queue accepts only ordinals above
  the snapshot boundary, including ephemeral events recorded after that
  boundary. Older ephemeral events are not replayed, even if they are still
  pending publication. Typed and handler queues do not shed published events;
  they are unbounded, and the publication queue-depth warning still applies.
- A handler is live-only and carries its event type, target, optional owner
  token, and a session-local `event-handler-<n>` handle. Handles start at one
  and are not reused within a session event core. `*` and concrete
  `subagent.` types include child events by default; other exact types do
  not. An explicit `includeSubAgents` overrides either default. Targets and
  owner tokens remain routing metadata, not authorization decisions.
- Keep the broadcast capacity, 4,096 pending publications, and record nesting
  limit of 1,000 in one table. Record nesting shares the existing JSON limit.

## Alternatives Considered

Reading the log and opening a live subscription separately can miss an event
or see it twice, particularly when completed recordings are still waiting in
the publication queue. Buffering every broadcast indefinitely would conceal
lag at the expense of unbounded memory.

## Consequences

The [shared golden harness](../../conformance/patterns/EventOrderGolden.gs)
captures the snapshot and drains a lossless, test-only live feed after a
scenario's final publication. The snapshot and feed register at the same
recording boundary. Production typed subscriptions remain bounded.
The comparison preserves field presence, nulls, and array lengths except
for ignored timestamps, and keeps tool arguments and other payload values
exact.
A `{"optional":[...]}` bracket matches its entire contents in place or
nothing; it does not permit arbitrary events.

Compare-only is the default. To refresh the event fixtures explicitly:

```sh
GALAXY_UPDATE_EVENT_GOLDENS=1 dotnet test test/Galaxy.Architecture.Tests/Galaxy.Architecture.Tests.gsproj \
  -c Release --filter 'FullyQualifiedName~RecordedSessionMatchesEventOrderGolden|FullyQualifiedName~LifecycleIdleMatchesEventOrderGolden'
```

CI rejects update mode. The command does not overwrite existing optional
brackets: a recording cannot infer optionality, so changes to those brackets
require an intentional fixture edit.

The contract does not define lag recovery at the in-process API, the fate of
pre-registration ephemerals, typed and handler queue capacity, handler handle
scope or explicit-filter precedence, or the golden syntax and which payload
fields count as volatile.
The decisions above define those details for this implementation. Tracked in
[#268](https://github.com/intergalactive/galaxy/issues/268).

## Decision update — 2026-12-22

[#268](https://github.com/intergalactive/galaxy/issues/268) supersedes the
unbounded typed queue. The typed snapshot and registration still share a
recording boundary, but each typed subscriber retains only the newest 1,024
matching live publications. As with recording-time broadcast, the next read
reports the number evicted since the previous report; reading then resumes
at the oldest retained event. There is no snapshot re-sync. Read the log by
cursor if the skipped records are needed.

The typed live feed accepts only sequence values above the registration
boundary. Earlier durable events come from the snapshot; earlier ephemeral
events come from the ring, even if they had not yet published at registration.
Handler queues stay unbounded and still trigger the publisher's queue-growth
diagnostic. Handler handles start at `event-handler-1` for each session and
are not reused. `*` and types beginning with `subagent.` include subagents
by default; other types do not. An explicit `includeSubAgents` takes precedence.

Goldens ignore timestamps. Envelope `id` and `parentId` and known payload
`requestId`, `toolCallId`, `interactionId`, `messageId`, and `turnId` fields
use placeholders numbered by first appearance. A different parent link
fails comparison even when IDs themselves are arbitrary. Optional brackets
still match all or none of their events in place; a skipped bracket does not
affect numbering. Regenerate recordings through the explicit update command
above.
