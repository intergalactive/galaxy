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
  informational and emitted at most once per client.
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

## Alternatives considered

Sending `connect` before starting dispatch could drop an early callback.
Inferring process exit from stdio EOF would turn launch diagnostics into a
generic connection error and could misreport a live child.

## Spec gaps and conservative choices

- EOF can precede the process-exit signal. Give exit a 100 ms arbitration
  window on the SDK clock before reporting a closed startup connection. Keep
  the last 8 KiB of stderr, preserving line breaks within the diagnostic.
  Represent Unix signal exits as `128 + signal`.
- Missing features are treated as no optional capabilities; absent
  configuration or digest remains unknown. Reject unsupported negotiated
  encoding and treat a non-integer protocol version as not reported.
- Start from `error` or `recovering` does not spawn another child. An explicit
  force-stop resets either state. Force-stop also interrupts a connecting
  client and resets it after cleanup, even when the kill wait times out.

## Consequences

Only owned stdio startup is implemented here. Other transports, public
connection-level registrations, session shutdown, and recovery are follow-up
work. Scripted peers exercise handshake and lifecycle races; the built
runtime verifies stdio interoperability and launch refusal.
