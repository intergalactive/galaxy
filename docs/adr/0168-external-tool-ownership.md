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
- The live session owns its registrations, keyed by connection; detach and
  close remove that connection's entries. Reserve a per-session FIFO slot
  when each replacement frame arrives, before scheduling its handler.
  Publish the complete replacement as one immutable prompt input.
- Keep the ordered provider schema separate from client metadata. Preserve
  JSON member order; retain the original string schema for dispatch while
  advertising a required `input` field for a string-typed patch override.
  Capture the current offering before each model attempt, including retries.
- At tool handoff, compare the request's external offering with the live
  registration. Settle removed calls as S08-008 before passing any remaining
  calls to per-call dispatch. That dispatch layer chooses the external route
  for registered overrides; its backend binds the handler when each call
  starts, not when the request is prepared.

## Scope and interim behavior

Sections 08 §4.3 and §6.6 distinguish request errors from dropped definitions.
An invalid or duplicate name, a reserved name, a built-in collision, or a
conflict with another owner rejects the request. An invalid schema or missing
description drops that definition with a configuration warning. Invalid
namespaces are flattened with a warning; valid namespaces are exposed in
metadata, not projected as deferred provider namespaces in this slice.
Permit explicit overrides of `run_program` and `tool_search_tool` by
reconciling the reserved-name rule with SDK tool-search override behavior.
Before any run binds an effective model, use the session's selected model
for metadata and updates. An update without either model uses an empty string
because the event requires a string. Registration and provider projection
can each publish an update: the former confirms the client replacement,
whereas the latter reports which model actually received a changed offering.

The production per-call dispatch bridge and string catalog entry build on
[intergalactive/galaxy#601](https://github.com/intergalactive/galaxy/pull/601).
This slice does not add an alternate execution backend. Resume registration
belongs to the resume lifecycle. Lazy extension tools and their native
exceptions remain out of scope.
