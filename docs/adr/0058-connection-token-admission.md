# ADR-0058: Connection-token admission

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

[ADR-0030](0030-request-pipeline-admission-and-errors.md) puts admission
before routing and strips tokens from `connect` parameters before dispatch.
[ADR-0046](0046-connection-handshake.md) handles handshake negotiation and
experimental opt-in. The standalone wrapper already removes the launch
secret from the environment before starting the host
([ADR-0052](0052-standalone-stdio-executable.md)).

## Decision

- Hash the extracted token once at startup and pass only its digest to
  the engine, outside launch settings and the child environment. Do not retain
  the plaintext. Choose whether to gate each connection at open.
  TCP is gated only with a non-empty configured token. Stdio, local-socket,
  in-process, and extension connections are ungated. WebSocket remains
  gated; its listener is not part of this change.
- A gated connection starts unauthenticated. The request admission step
  checks the token before access, experimental, shutdown, or routing
  checks. Non-`connect` requests get `-32001`; a wrong or missing token
  gets the cataloged `-32002` error. Hash the decoded token's code units
  with SHA-256 and compare fixed-size digests with
  `CryptographicOperations.FixedTimeEquals`. An ungated connection refuses
  a non-empty string token with `-32003` and a present non-string token
  with `-32602`; a gated connection treats a non-string token as invalid
  credentials (`-32002`).
- Commit negotiated client state and activate the connection only when a
  successful `connect` reply is queued. A failed handshake neither opens
  the gate nor publishes identity or experimental opt-in. Before activation,
  drop inbound notifications at the reader, including cancellation, and
  send no unsolicited frames. Runtime-to-client requests fail locally
  with `-32001`. Request errors and framing-level error handling still work.
- As decided in [#152](https://github.com/intergalactive/galaxy/issues/152),
  ungated requests already qualify for admission before `connect`: they use
  JSON, have no client identity, and do not opt in to experimental behavior.
  A later successful `connect` applies its parameters to subsequent requests.
  This includes being able to call `runtime.shutdown` without first
  handshaking on stdio.

## Spec gap

- A repeat `connect` on gated connections still needs the correct token;
  refusing a repeat attempt does not revoke a previous successful admission.

## Consequences

TCP-class in-memory connections exercise the same admission and frame
paths as stdio without opening a socket. A WebSocket connection opened
internally without a token fails closed. The future listener must refuse
to start without a configured token. Token admission cannot override the
[loopback-only policy for plain TCP](0097-session-directory-and-loopback-tcp.md).
