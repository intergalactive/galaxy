# ADR-0144: SDK session creation and initialization

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

The runtime can send session-scoped requests before replying to
`session.create`, and can emit events immediately after its reply
(spec 02 §5.3 and spec 16 §8.3). A create can replace a session already
registered under the same ID.

## Decision

Validate the tool policy and all schema-marked experimental options in
the effective configuration, including inherited defaults and nested
provider fields, before starting the runtime. Reserve a caller-supplied
ID or a client-generated UUIDv4, and register the new session and its event
subscriber before sending the request. Publish the response fields on
that session only after verifying its ID. Restore the prior session
after a failed create unless the connection has already ended. On
receipt of the create reply, the RPC reader settles the mapping before
routing the next frame. A timeout restores the mapping under the routing
lock, before a late reply can be ignored and its following event routed.
If the request was already admitted to the wire, the SDK sends cancellation
and keeps its queue entry until the runtime replies or the connection closes
([ADR-0153](0153-sdk-callback-routing.md)).

Keep initialization ordering per client, not per connection or workspace.
Each queued entry depends on all earlier overlapping entries. Cancelling
a waiter completes the caller's wait but does not release its entry until
its predecessors finish. A session-scoped callback carries async-local
context through its response write and cannot re-enter initialization
that it is blocking directly or through another queued entry
(spec 16 §8.5 and spec 19 S16-011).

## Consequences

Independent sessions can initialize concurrently. Session state directory
metadata is not used to set the working directory or infer a workspace.
Registration slots for later callback surfaces do not advertise support.
The SDK sends no options patch and does not add an unimplemented resume
or delete flow (spec 16 §12.3).
