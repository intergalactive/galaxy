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
default to off without an explicit experimental session setting. Continue
reading only registered runtime knobs; do not import environment variables as
flag overrides.

Each engine registers the current service for each session ID. A session
keeps a stable handle so its consumers see reconfiguration, while observers
subscribed to a replaced service stop receiving updates. Aliases can point to
the same handle without taking ownership of it. Dispose the owning
registration at the start of session close so pending reads can finish
before request draining.

The session methods return `{flags, revision}`. Revision zero is the
initial state, and each accepted configure or update advances it.
`configure` replaces the explicit overrides (omitting them restores the
session baseline); `update` patches them. `read` without a revision or
with a different revision returns immediately. An equal revision waits
without holding the dispatch barrier or pinning teardown. Cancelling it cancels only that
wait and returns `-32800` with `Revision read cancelled`.

Capture a single immutable flag map at model-run admission and carry it on
every attempt, including retries and follow-ups. Standalone provider runs
capture it when the provider turn is built. Later updates affect live reads
and subsequent runs, not in-flight policy.
