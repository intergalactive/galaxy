# ADR-0182: Run driver and run markers

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

A FIFO item can be reserved before a turn starts, and one run can span multiple
model turns and retries. An interrupted run must be distinguishable from
completed work without exposing new events on public session streams.

## Decision

- Admit the run using the session generation's [existing event writer](0068-session-event-recording-and-publication.md). A stale
  autopilot claim is retired before marking the run started. The effective turn
  mode is pinned in the run work; session mode and permissions are not rewritten.
  No run state belongs to the transport connection or fixes a workspace root.
- Record the root `session.run_started` receipt before setup can emit anything.
  Carry the FIFO reservation's setup cancellation into initialization and use
  main-run cancellation for dispatched attempts. Setup cancellation does not
  produce a provider failure. At finalization, main-run abort takes precedence
  over a failure, successful response, or an attempt-only interruption.
- Keep a separate asynchronous history read lease from capture through
  persistence; history rewrites take its write side. Capture live prompt inputs
  under the session state lock without holding it across I/O. The canonical
  conversation takes over the current interaction ID and restores it at commit.
- Reuse the [request-slot builder](0173-request-slot-layout.md) and provider preparation. Repair tool pairs
  only in the outgoing copy, seed continuation effort from recorded history,
  and omit unsupported native files from requests without removing their
  durable attachment data.
- Commit the root run's conversation once, release the history lease, settle
  the run, and clear pending work on a tool rejection. Record one
  `session.run_ended` receipt after final persistence. Both receipts remain
  internal and durable; the session-events specification controls persistence
  when it differs from the agent-loop summary.

## Specification gaps and follow-ups

- The run-marker contract requires an origin ID even when an input-less
  continuation has no prior run. Use the preceding run's origin when known,
  otherwise mint one ID and share it between both receipts.
- The specification does not define the special terminal-tool persistence
  mode in terms of canonical message classes. Keep all event-backed messages;
  when the invoker reports terminal-tool success, do not promote that run's
  temporary retained context. The ordinary run preserves retained context.
- A mid-run model switch can coincide with unresolved tool calls; the
  specification does not say how to migrate their outstanding event identities.
  Preserve those identities until settlement and adapt them in outgoing
  requests. Shape completed history for the changed model and commit it only
  if the model and conversation snapshot are still current.
- Cancellation reporting, close/suspend cuts, and cold-resume repair are
  separate lifecycle slices. This driver does not infer a close/suspend reason
  from an ordinary cancellation token.
