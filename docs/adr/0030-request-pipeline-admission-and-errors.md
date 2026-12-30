# ADR-0030: Request Pipeline, Admission, and Error Mapping

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

[ADR-0027](0027-generated-router-and-native-handler-registry.md) separates
incoming contract lookup from native invocation. Requests need an admission
boundary before application code runs, and the response and any deferred
notifications need to pass through the same writer. The classifier and writer
from [ADR-0022](0022-protocol-classifier-outbound-writer-and-limits.md) own
envelope validation and wire ID preservation.

## Decision

Each accepted transport request starts an independent connection-owned task
and gets a distinct dispatch token, unrelated to the client's request ID. It
flows in a separate ambient slot alongside the
[runtime contexts](0018-ids-state-scopes-and-cancellation-flow.md).
If the transport handed off a body just as the connection closed, the engine
owns the rejection task. The dispatcher performs these steps:

1. Install the engine's host-event isolation scope and the connection's
   captured client context for this task.
2. Verify the connection is still registered with this engine (`-32096`,
   `SX-002` on failure). Run the token-gate hook, check access in the generated
   **incoming** contract row, and then run the experimental-gate hook. Neither
   metadata lookup nor admission invokes a native body.
3. Check the shutdown latch (`-32000`, `SERVER_SHUTTING_DOWN`). The exceptions
   are `runtime.shutdown`; `session.detach`, `session.destroy`, and
   `status.get` during host preparation; supervised-host `session.detach`
   even after preparation; and session-close settlement callbacks for work
   already admitted. Pending [intergalactive/galaxy#101](https://github.com/intergalactive/galaxy/issues/101),
   the optional settlement hook works in both shutdown phases: it admits only
   an exact match for the method, session ID, and request ID on the requesting
   connection. No production code registers settlement keys in this slice,
   so settlement calls have no additional wire exemptions and receive
   `-32000` by default. The session barrier bypass list does not grant shutdown
   exceptions.
4. Strip `token` from `connect` parameters after admission and before dispatch.
5. Dispatch generated engine-handled leaves first. Until a lifecycle owner
   supplies the body, these return an unhandled-method error; they do not
   fall through to native handlers.
6. Require a bound inbound route. An unknown, unbound, or outbound-only route
   returns `-32601` (`S02-003`).
7. Invoke server bodies with the declared parameter arity. After successful
   `connect`, store the client identity and negotiated client-task support on
   the connection for subsequent calls.
8. Recheck access and shutdown before session dispatch. Require a string
   `sessionId` and remove every occurrence of that top-level member from
   the handler's parameters. For the three send methods, accept omitted mode,
   explicit null, `enqueue`, `immediate`, or `interrupt`. Reject any other
   value with `-32602` before global session lookup. Resolve the public ID to
   the live native session scope, dropping stale entries, then take the
   relevant lifecycle or shared dispatch barrier hook. Recheck liveness and
   routing under the session gate, and count activity using the engine clock
   before invoking its body. For owner-only routes, read the session ID and
   check only the caller's owning attachments under the session gate before
   preparing parameters (protocol §6.2 routing rule and §6.3 caller classes).
   On a miss, return `-32601` without looking in the global session map or
   copying parameters. Preparation uses the exact verified session and
   exposes its usual errors to the owner. Recheck liveness and ownership
   before dispatch.
9. Finalize errors and enqueue a response echoing the original ID. On success
   enqueue only this dispatch token's notifications on the same writer, then
   run its post-response work. On failure discard staged notifications and
   work. There is no cross-request ordering or atomic multi-frame batch.

Local authority is a property of the connection transport, not its inputs,
authentication, or who launched the process. Stdio, user-only local sockets,
and in-process connections qualify; TCP, WebSocket, and extensions do not.
Generated `localAuthority` leaves refuse callers without local authority, and
`noExtension` leaves refuse extension callers. Both checks run at admission
and return `-32022`, `S02-018`, and only `data.method`. Neither requests nor
network transports can mark a connection as supervised or an attachment as
borrowed.

Structured errors preserve code, message, and data, including absent versus
explicit null. Plain errors use `-32603` and `SX-001`, or `SX-009` when empty.
Missing and unknown session bindings supply `SX-006` and `S02-004` as plain
details. An offline refusal uses `-32021`, `S02-014`, and only `data.target`.
Expected application failures can instead return `{success:false, error}`.
Native feature handlers use `NativeHandlerErrors` to create the recognized
exceptions or the application-failure result without depending on dispatcher types.
Rejection diagnostics contain only fixed stages and numeric codes, not values
from requests or error data.

## Alternatives considered

Invoking the router to probe admission can run a handler before a refusal.
Duplicating the incoming method table would let access drift from the schema.
An independent notification writer could deliver a session notification
before the response that introduced its ID.

## Consequences

Token authentication, experimental checks, lifecycle and barrier locking,
extension restrictions, and supervised-host provisioning remain with their
owners. The hooks do not implement those policies. The shutdown fixture
supplies an engine `status.get` body; no production lifecycle leaves are
added here.

Protocol §6.1 step 8 specifies live-session admission and the lifecycle and
barrier guards, not a second owner for the transport request task. The dispatcher
holds the selected hook's lease through the native invocation and releases it
on all exits. Session retirement and active-reference draining belong to the
lifecycle owner (protocol §§6.4–6.5; runtime admission/retirement leases);
this slice neither reparents requests nor changes their cancellation token.

The shutdown wording names session-close settlement callbacks as a category,
not a list of wire methods. The interim internal hook stores immutable
correlation keys, not predicates. Admission compares keys under the engine's
session gate without taking an owner lock or running owner code. String request
IDs compare by decoded value; numeric IDs compare by their exact JSON token
without rounding, and never match a string ID. The owner disposes the
registration when the work is no longer outstanding; closing the connection
also clears its registrations. This slice registers no production settlement
methods. A match bypasses only the shutdown gate, not admission, routing, or
session checks.

The in-memory duplex test fixture adapts the
[scripted peer](0016-scripted-peer-and-wire-tier.md) to act as the caller
over complete JSON-RPC bodies. It exercises the real classifier, dispatcher,
and writer without a subprocess, a clock delay, or a second framer. Cases
that intentionally send invalid parameters or noncanonical IDs can inject
the raw body at the same seam.

## 2026-12-20 amendment: invalid send mode ([#102](https://github.com/intergalactive/galaxy/issues/102))

For `session.send`, `session.sendAndWait`, and `session.sendMessages`, the
dispatcher checks `mode` after validating `sessionId` and before resolving
it. Omitted or null modes pass. Non-null values must match `enqueue`,
`immediate`, or `interrupt` exactly, including case.

An invalid mode returns `-32602` with SX-005 and no `data`, without wrapping
the message in SX-001: `Invalid send mode '<value>'. Supported values are:
enqueue, immediate, interrupt.` The formatter uses the received string or
compact JSON for any other value. The mode error takes precedence over an
unknown session, and nothing is queued or recorded.

## 2026-12-29 amendment: unencodable replies ([#716](https://github.com/intergalactive/galaxy/issues/716))

Every reply path encodes its response through one dispatcher helper. If the
result or error cannot be encoded, for example because it holds an escaped
lone surrogate, the request still settles exactly once. The reply becomes
`-32603` with the catalog's no-details text (SX-009) for the request's
method, the same text that
[ADR-0031](0031-sdk-json-rpc-engine.md) uses for an unencodable callback
result. The original ID is echoed and no `data` is sent. Diagnostics record
only the failure's type through the bounded delivery-diagnostics sink and a
`Finalization`/`-32603` rejection; they never include the payload or the
exception message.

The fallback is a failure in the sense of step 9: the dispatcher discards
staged notifications and post-response work and does not open event gates.
The in-flight entry is removed as for any other reply, so the wire ID can be
reused. A `connect` reply that cannot be encoded is a failed handshake under
[ADR-0058](0058-connection-token-admission.md): it sends the error but does
not commit client state or open the token gate. A warm resume whose reply
cannot be encoded fails before it commits, and the ordinary completion path
sends the internal error. Notifications are encoded when a handler stages
them, so a failure there is a handler failure, not a reply failure.

## 2026-12-30 amendment: long error messages ([#194](https://github.com/intergalactive/galaxy/issues/194))

An error message that echoes a request value, such as SX-005 for an invalid
send mode, can exceed the JSON writer's single-string limit of 166,666,666
characters while the request still fits the body budget. The dispatcher
writes the error `message` in segments, so the reply keeps its code and full
text instead of falling back to the internal error above. The value is not
truncated, and the encoded bytes match a single-call write.
