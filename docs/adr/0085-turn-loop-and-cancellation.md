# ADR-0085: Turn Loop and Cancellation

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

The [loop contracts](0079-turn-loop-contracts.md) and
[provider dispatcher](0080-provider-dispatch-and-attempts.md) describe
attempts separately from runs. Cancelling an attempt task would let the run
finish before the attempt finished recording its effects.

## Decision

- Use a channel-backed, single-reader drain. It calls one run at a time
  and returns typed results. An aborted run stops the drain without
  consuming the next item; admission, clearing, and idle coordination are
  separate concerns.
- Rotate the main cancellation source per run. Setup and lifecycle work
  have separate sources. Abort targets the main source if present, or
  setup otherwise; callers may preserve lifecycle work.
- The main source signals an HTTP registration, not the attempt task.
  Each attempt combines that registration with its own interrupt source.
  The callbacks record their sources before signalling the request. A
  transport-only interruption can continue the run. At the handoff to
  completion work, recheck the main token and prefer main abort over
  an interruption, even if only the interrupt callback has signalled HTTP.
  Check again after completion work so an abort during completion also
  stops the run.
  A main abort reports S05-006. Await each started attempt and its
  completion work without cancelling either wait.
- Track dispatch independently of whether an attempt started. For the
  built-in HTTP transport, a positive socket send count during an HTTP
  request write confirms dispatch, even if a partial send ends in
  cancellation. Proxy tunneling and TLS setup do not count. For an opaque
  stream, only a successful non-empty write confirms dispatch. A custom
  HTTP handler that exposes no write progress confirms dispatch only
  through a successful send task. Arm cancellation tracking before
  invoking the handler. If cancellation is already requested when the
  handler's task is published, it wins even when the cancellation
  observer has not run. After publication, a successful send already
  visible when cancellation is observed counts even if the response
  consumer has not resumed.
  Without dispatch evidence, cancellation does not emit
  `model.call_failure`. If a main abort is already requested, it takes
  precedence over failure reporting for an undispatched attempt. Otherwise
  connection and configuration failures still emit the event even when no
  request bytes were written.
- A run starts at turn zero, or at the supplied previous turn count plus
  one. Emit a durable start and exactly one durable end per started turn;
  report failure before the end and settle after it. An abort during
  settlement stops queue draining without changing the recorded outcome.
  Close rejects new work and cancels the active run before waiting for
  admission to drain. Orphan cleanup rechecks owners and retentions before
  claiming close; a turn that starts while ordinary admissions are draining
  wakes that check. The admitted run keeps its event writer through
  settlement, so publication drains before the route is removed. Turn
  callbacks can request non-waiting close but cannot await their own drain.
  Carry continuation state between turns.
  There is no main-loop iteration cap. This slice
  retains retry outcomes but never delays or retries them.
- Declare turn payloads in the public schema event map. This adds typed
  public events without rewriting existing stable record branches.
  Use the shared event core and the same public projection as other
  conversation events.

## Alternatives Considered

Passing the main token through the full attempt could interrupt durable
work. Reusing the interrupt token could cancel the next attempt. Assigning
turn IDs per HTTP request would give retries new turn boundaries.

## Consequences

The provider client opens a dispatcher-owned attempt and gives its response
to a provider-specific stream reader. Wire decoding, retry decisions,
tool execution, and run-finalization policy can extend those seams without
changing the turn boundaries. Tests share provider-neutral scripts and the
existing manual clock.

Cancellation precedence and failure classification before dispatch are
tracked in [#305](https://github.com/intergalactive/galaxy/issues/305).
