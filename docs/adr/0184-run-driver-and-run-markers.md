# ADR-0184: Run driver and run markers

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

A FIFO item can be reserved before a turn starts, and one run can span multiple
model turns and retries. An interrupted run must be distinguishable from
completed work without exposing new events on public session streams.

## Decision

- Admit the run using the session generation's [existing event writer](0068-session-event-recording-and-publication.md). A stale
  autopilot claim is retired without run markers, but still hands off
  cancellation so an abort stops the drain. The effective turn mode is pinned
  in the run work. A runtime continuation looks up the recorded mode by
  originating request ID, even after intervening runs, unless explicitly
  overridden. Session mode and permissions are not rewritten.
  No run state belongs to the transport connection or fixes a workspace root.
- Record the root `session.run_started` receipt before setup can emit anything.
  Carry the FIFO reservation's setup cancellation into initialization and use
  main-run cancellation for dispatched attempts. Setup cancellation does not
  produce a provider failure. At finalization, main-run abort takes precedence
  over a failure, successful response, or an attempt-only interruption.
- Keep a separate asynchronous history read lease from capture through
  persistence; history rewrites take its write side. Capture live prompt inputs
  under a cancellable asynchronous session state read lock. Release the state
  lock and the engine session gate before calling host MCP discovery. Compare
  external definitions by value and compose with the latest tool policy.
  If the definitions keep changing across three attempts, fail the run
  rather than dispatching with stale tools. The canonical
  conversation takes over the current interaction ID and restores it at commit.
- Reuse the [request-slot builder](0173-request-slot-layout.md) and provider preparation. Repair tool pairs
  only in the outgoing copy, seed continuation effort from recorded history,
  and omit unsupported native files from requests without removing their
  durable attachment data. Per-turn request headers go through the provider's
  existing header builder for both single messages and batches.
- Commit the root run's conversation once, release the history lease, settle
  the run, and clear pending work on a tool rejection. Record one
  `session.run_ended` receipt after final persistence. The receipt's commit
  boundary hands off cancellation and fixes the outcome shared by the receipt
  and the returned run result. Both receipts remain
  internal and durable; the session-events specification controls persistence
  when it differs from the agent-loop summary.

## Open specification questions

- [#650: Which origin ID should a continuation without a prior run use?](https://github.com/intergalactive/galaxy/issues/650)
  For now, use the preceding run's origin when known; otherwise mint one ID
  and share it between both receipts.
- [#651: Which message classes persist after terminal-tool success?](https://github.com/intergalactive/galaxy/issues/651)
  For now, keep all event-backed messages, but do not promote that run's
  temporary retained context. Ordinary runs preserve retained context.
- [#652: How should unresolved tool-call identities survive a model switch?](https://github.com/intergalactive/galaxy/issues/652)
  For now, preserve those identities until settlement and adapt them in outgoing
  requests. Shape completed history for the changed model and commit it only
  if the model and conversation snapshot are still current.

## Follow-ups

- Cancellation reporting, close/suspend cuts, and cold-resume repair are
  separate lifecycle slices. This driver does not infer a close/suspend reason
  from an ordinary cancellation token.
