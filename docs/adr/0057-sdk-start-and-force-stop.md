# ADR-0057: .NET SDK startup and forced shutdown

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

The stdio launcher owns the runtime process. The RPC engine owns framing
and dispatch, but not the client's readiness or process lifetime. The SDK
needs a single owner for startup, negotiated metadata, and forced teardown.

## Decision

- Start the engine with callback and notification handlers already installed.
  Stdio is ungated; requests arriving before the `connect` response are
  handled without waiting for readiness.
- Treat launch, `connect`, version validation, and requested registrations as
  one operation. Publish readiness and metadata together. No registrations
  are configured by the SDK yet. The registration path and optional wrappers
  reject missing features before sending; a listed feature's `-32601` maps
  to the same error. Raw calls preserve the wire error.
- Generate the SDK's maximum protocol version and bundle digest with the same
  tool and inputs as the runtime. Diagnostics for a different digest are
  informational and queued at most once per client, without waiting for the
  application logger.
- Concurrent starts share completion and failure; callers can cancel their
  own wait without stopping another caller's startup. Each start gets a new
  initialization lifetime and connection epoch. An epoch fence rejects old
  notification and callback admission; connection disposal cancels pending
  callbacks.
- Forced shutdown closes the RPC engine without sending shutdown or request
  cancellation frames. It requests a hard kill and waits at most ten seconds
  for the owned child, then finishes the separate stderr drain. Unix observes
  exit without reaping first so the PID cannot be reused between the kill
  decision and the signal. Windows observes exit through the process handle.
  At a kill timeout, keep ownership and reject a replacement start until a
  later stop retries the kill or confirms exit. Overlapping stops share one
  kill deadline. The client stays in `error` after failed startup until stopped.
- On observed child exit, suppress further writes and give stdout a separate
  five-second drain so already-flushed replies can settle pending calls. If
  stdout stays open, fail unresolved calls when that drain ends. The stdout
  and stderr deadlines start together, and cleanup joins the active stderr drain.
- Buffer startup stderr without a size cap and echo it with a
  `[galaxy-runtime]` prefix on each line. The echo queue has four slots and
  never blocks diagnostic capture. At readiness, release the full startup
  buffer and keep the last 8 KiB for loss diagnostics, matching the defined
  recovery tail size rather than filling a spec gap. This limit does not
  apply to the startup exit error.
  Probe native exit before accepting a reply and again at the readiness fence.
  Preserve Unix signal exits as `128 + signal`.
- Treat missing features as no optional capabilities and leave absent
  configuration or digest unknown. Reject unsupported negotiated encoding
  and treat a non-integer protocol version as not reported.

## Alternatives considered

Sending `connect` before starting dispatch could drop an early callback.
Inferring process exit from stdio EOF would turn launch diagnostics into a
generic connection error and could misreport a live child.

## Spec gaps

- EOF can precede process exit. Wait up to 100 ms on the SDK clock for the
  exit notification, then probe native process state under the same lock as
  kill and reap. Report a closed startup connection only if exit is still
  unconfirmed.
- Cancellation of a shared `StartAsync()` wait is caller-local. It does not
  cancel startup for another caller.
- Stderr echo backpressure is unspecified. Drop echo chunks when the queue
  is full so a blocked SDK stderr sink cannot stall the child. Diagnostic
  capture is unaffected by echo drops.
- No reply deadline is specified for the handshake or general RPCs. Use the
  60-second `sendAndWait` default per request on the SDK clock. Expiry fails
  startup through its usual cleanup, and a connected call drops late replies
  without cancelling runtime work.

## Consequences

Only owned stdio startup is implemented here. Other transports, public
connection-level registrations, session shutdown, and recovery are follow-up
work. Scripted peers exercise handshake and lifecycle races; the built
runtime verifies stdio interoperability and launch refusal.

## 2026-12-20 amendment: stderr echo backpressure and redaction

[#176](https://github.com/intergalactive/galaxy/issues/176) replaces the
four-slot echo queue with a 64 KiB limit on waiting child stderr bytes.
An in-progress echo write does not count toward the limit. The reader
never waits for the echo sink: it queues the bytes that fit and counts
the rest as dropped. When the echo worker finds the queue empty again,
it writes one S16-031 line for the bytes dropped since the previous
marker. Diagnostic capture still sees all child stderr, regardless of
echo backpressure. The existing drain deadline still applies.

For [#218](https://github.com/intergalactive/galaxy/issues/218), redact the
final echo stream after drops and line formatting, including the drop
marker. Keep redaction state across writes and flush it at the end of the
echo drain. Diagnostic redaction is independent of echo redaction.

## Amendment — 2026-12-20 ([#179](https://github.com/intergalactive/galaxy/issues/179), [#212](https://github.com/intergalactive/galaxy/issues/212))

The `connect` handshake now has its own 30-second budget on every connection
kind, starting when the writer sends `connect`. Compare the observed reply
and child exit times to the same cutoff, even if the timer or the startup
continuation is late. Expiry reports
S16-025, the startup timeout also used for missing readiness, and appends the
last 8 KiB of each nonempty output stream for an owned child. Failed startup
still uses forced cleanup. Other requests keep their existing budgets.

Spawn failure or loss of the process handle before a confirmed exit reports
S16-032 with the underlying error as its cause. When the SDK confirms exit
but cannot read the code, S16-024 reports `unknown` and retains the cause.
