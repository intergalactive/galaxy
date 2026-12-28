# ADR-0168: Own external tool definitions per connection and session

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

A model request has an ordered tool offering, but clients may replace their
registrations while the request is in flight. The runtime needs both the
request snapshot and the current registration: a removed override must not
fall through to a native handler for the same name.

## Decision

- Validate names, duplicates, reserved names and collisions before publishing
  the new registration. Validate a create collision against the offering
  computed for the staged session, so construction can roll back. A rejected
  replacement leaves every client's registration unchanged.
- The live session owns its registrations, keyed by weak connection identities.
  Detach and connection close remove that owner's entries. Session teardown
  clears its registrations and untracks them from direct connections without
  affecting their other sessions. Prune dead owners before conflict checks,
  offering and call start. Reserve a per-session FIFO slot
  when each replacement frame arrives, before scheduling its handler.
  Publish the complete replacement in the immutable tool configuration used
  by prompts and [warm resume](0167-warm-resume-and-live-attach.md).
  Attach and live-ID create do not transfer registrations. Warm resume keeps
  peer registrations and applies every allowlist clause (deny wins) to all
  offered tools, including overrides. Live-ID create reports the current
  offering rather than the initial create response.
- Keep the ordered provider schema separate from client metadata. Preserve
  JSON member order; retain the original string schema for dispatch while
  advertising a required `input` field for a string-typed patch override.
  Capture the current offering before each model attempt, including retries.
- At call start, claim the live registration only if its connection identity
  matches the request's offering. Same-owner updates remain eligible; another
  connection taking the same name does not inherit an in-flight call. Settle
  removed calls as S08-008 and surviving external calls as a no-handler failure;
  neither falls through to a native handler.
- Use the [per-call dispatch route table](0166-tool-invocation-input-and-dispatch.md)
  to classify the snapshot entry before claiming it. A name outside the
  request snapshot is not eligible just because it was registered later.
  Only built-ins in the same snapshot receive provider argument normalization.
- Record the assistant message ID and call position on paired tool failures
  using the optional `toolCallOccurrence` event field. Replay uses the field
  to distinguish duplicate call IDs; older events retain the existing
  matching behavior.

## Scope and interim behavior

Sections 08 §4.3 and §6.6 distinguish request errors from dropped definitions.
An invalid or duplicate name, a reserved name, a built-in collision, or a
conflict with another owner rejects the request. An invalid schema or field
type, missing description, or an invalid `defer` value drops that definition
with a configuration warning. Invalid namespaces are flattened with a warning.
Valid namespaces are exposed in metadata; provider-side namespace projection
is deferred.
Permit explicit overrides of `run_program` and `tool_search_tool` by
reconciling the reserved-name rule with SDK tool-search override behavior.
The three tool RPCs are experimental in protocol v1. Without opt-in at
`connect`, they return `-32020` before mutation. Without an explicit model,
`tools.list` uses the normal initial-model selection. Before any run binds
an effective model, use the session's selected model for metadata and
updates. An update without either model uses an empty string to invalidate
session-wide metadata; it does not bind the default model. See
[intergalactive/galaxy#605](https://github.com/intergalactive/galaxy/issues/605).
Registration and provider projection
can each publish an update: the former confirms the client replacement,
whereas the latter reports which model actually received a changed offering.

P03.89, the external tool round trip, builds on P03.87 and this slice. It
binds the production handler at call start and settles pending calls when
the owner disconnects. This slice does not add an execution backend.
Warm resume may replace only the resuming connection's registration.
Lazy extension tools and their native exceptions remain out of scope.
