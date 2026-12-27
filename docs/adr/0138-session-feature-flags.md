# ADR-0138: Session feature flags

- **Status:** Accepted
- **Date:** 2026-12-25

## Decision

Advertise `featureFlags` and `session.featureFlags` only to opted-in
connections and only when each namespace is fully implemented. The three
server methods are internal SDK plumbing:
list the built-in catalog, resolve a hypothetical session against runtime
settings, and read the runtime's already-resolved provider gates.

Resolve defaults (or an explicit base map), then settings, then session
overrides. Ignore unknown flags, match aliases case-insensitively, and keep
both provider gates fixed to the engine's startup values. Experimental flags
default to off without an explicit experimental session setting. An opted-in
client can set `isExperimentalMode` and `featureFlags` when creating a session.
The runtime does not read feature-flag environment variables; a launcher that
supports them passes explicit session overrides.

Each engine registers the current service for each session ID. A session
keeps a stable handle so its consumers see reconfiguration, while observers
subscribed to a replaced service stop receiving updates. Aliases can point to
the same handle without taking ownership of it. A revision read releases its
admission lease before waiting. Normal shutdown drains admitted requests
before disposal; when disposal starts, it destroys the service and wakes
pending reads.

The session methods return `{flags, revision}`. Revision zero is the
initial state, and each accepted configure or update advances it, even
for a no-op or unknown-only write. Validate the entire map before
applying it, including entries with unknown names.
`configure` replaces the explicit overrides (omitting them restores the
session baseline); `update` patches them. `read` without a revision or
with a stale or future revision returns immediately. An equal revision
compares and subscribes atomically and waits without holding the dispatch
barrier or pinning teardown. It returns the first committed snapshot, not
the state the reader happens to see when it resumes. Cancellation only
settles that waiter (`-32800`, `Revision read cancelled`); owner disposal
settles pending reads with the unknown-session error (`-32603`). A waiter
never follows a reused session ID. See the decision in
[intergalactive/galaxy#521](https://github.com/intergalactive/galaxy/issues/521).

Capture a single immutable flag map at model-run admission and carry it on
every attempt, including retries and follow-ups. Prompt preparation and
provider policy use that same snapshot. Standalone provider runs
capture it when the provider turn is built. Later updates affect live reads
and subsequent runs, not in-flight policy.
