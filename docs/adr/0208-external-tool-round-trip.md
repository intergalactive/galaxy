# ADR-0208: Run the external tool round trip

- **Status:** Accepted
- **Date:** 2026-12-29
- Slice: P03.89

A claimed external tool call now waits for an answer instead of failing at
call start. It builds on the call-start claim from ADR-0168 and the tool
phase from ADR-0194. The host keeps the `custom-tool` permission gate. Once the
gate approves, the host's `DispatchExternalToolAtCallStart` returns `nil`,
which means "run the round trip". A non-nil result still settles the call with
that failure, as before. If the hook throws, the call settles with S08-012:
variant 0 goes to the model, and variant 1 (the `<error>…</error>` form) goes
to the tool's session log.

Admission happens under the session gate. The route must still be the
session's current generation and the session must be live. Its pending store
must be the session's current store. Neither the turn nor the caller may be
cancelled, and the owning registration must still be live and attached to the
session. A refused admission becomes a failure with S08-179 ("External tool
request refused because the owning turn is stopping."). It opens no pending
entry and publishes neither `external_tool.requested` nor
`external_tool.completed`. The
request is opened in the pending store with the owner as its responder, and
`external_tool.requested` is published. If the owner is a client connection,
the event goes to every subscriber. If the owner is an extension, it goes only
to that connection. A direct (in-process) owner has no connection, so its
request is broadcast like a client's. When an owner connection closes, it
rejects the requests that it owns. The model then sees S08-011 for an
extension owner and S08-009 for a client or direct owner. A closing connection
that does not own the request leaves it waiting.

`session.tools.handlePendingToolCall` accepts the first valid answer and
returns `{success:true}`. Later answers, and answers with an unknown or
malformed request ID, return `{success:false}`. An answer that has neither a
result nor a non-empty error string is rejected as invalid and does not settle
the call. A string result is model text. For an object result, the model text
is `textResultForLlm`, and a `null` result becomes `""`. `resultType` is
normalized as decided in intergalactive/galaxy#346. If it is absent, it becomes
`failure` when `error` is truthy and `success` otherwise. If it is present but
unknown or not a string, it becomes `failure`. An `error` answer is logged and
reaches the model as S08-010. The exception is the S08-011 sentinel, which is
passed through unchanged. Exactly one `external_tool.completed` follows the
request. On turn abort, the waiter cancels the request with S08-009 and
publishes the completion. If the waiter loses that race, it awaits the
settlement instead. When an answer or an owner-gone rejection settled the
request, the waiter publishes the completion and the model sees the answer,
S08-011 for a departed extension owner, or S08-009 otherwise. When the abort
drain settled it (reason S05-033), the drain publishes the completion, so the
waiter does not. The runtime never times out a waiting call.

Sibling calls in one tool phase run concurrently on the turn's inherited
ambient lock owner. Each waiter resets that owner before it publishes
request and completion events, so two siblings cannot appear to re-enter one
write lock. This is safe because the turn holds no session lock during the
phase.

`session.tools.listPendingRequests` returns waiting external calls in request
order. `session.tools.getBuiltinDescriptors` returns the static descriptor of
every built-in tool that this build knows, whether or not it is offered. Each
descriptor has the 08 §4.1 fields. The call reads the descriptors only; it does
not change the active tool set. The catalog includes `apply_patch` with its
canonical freeform descriptor (`type: "custom"` and the Lark grammar `format`
from 08 §9.6) and `task_complete` with its `summary` input. `isTerminal` comes
from each built-in's definition, so it is true for `task_complete` and false
for the others. `hasSummariseIntention` is true for the whole `bash` and
`powershell` families (run, read, stop, list and write), and for view, create,
edit, apply_patch, edit_notebook, grep, rg, glob, web_fetch and web_search.
The catalog therefore also lists `write_bash` and `write_powershell`.
`session.tools.execute` is not part of the schema. A call to it, with or
without experimental opt-in, fails with method-not-found (`-32601`) and S02-003
`Unhandled method session.tools.execute`.

Without a tool phase, the round trip's model-facing text is recorded as the
call's failure message. Side turns, the durable store, cold-resume
reconstruction, answers after respawn, and the real `custom-tool` permission
are out of scope.

The open points were decided in
[#717](https://github.com/intergalactive/galaxy/issues/717), and 02 §8.2 and
08 §4.1 now carry that wording:

- `session.tools.execute` is omitted entirely; calls get method-not-found.
- The admission refusal text is catalogued as S08-179.
- `hasSummariseIntention` uses the set above.
- `apply_patch` is listed with its canonical descriptor.
- A client owner's disconnect gives S08-009.
- A direct-owner request is broadcast like a client's.
