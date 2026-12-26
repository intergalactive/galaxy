# ADR-0140: SDK session configuration

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

The SDK needs a session configuration surface before it can create sessions.
The public options should be narrower than the generated contract and must
distinguish omitted values from explicit false, empty lists, and a null ID.

## Decision

Build configuration on the generated create, system-message and provider
DTOs. Require an explicit tool policy, which may be empty. A configured
session sends `envValueMode: "direct"` and `includeSubAgentStreamingEvents`,
defaulting the latter to true. Omit other unset values. `OnEvent` is a local
subscriber, not a callback capability. Keep `permissionModeResult` opaque
in the existing generated result. System-message content is either a string
or a list of JSON blocks; preserve block order and metadata in the wire array.

Retain a detached snapshot of supplied values. Re-supply the tool
declarations and policy, system message, provider, streaming overrides, and
event subscriber when needed. The ID is addressing information and the
session working directory is durable. Re-supply the explicit model alongside
a whole-session provider: both create and resume require a non-blank model
from the caller. Reject omission or blank values locally even if the provider
declares `modelId`. Without a whole-session provider, the model is durable
and not a re-supply override.
Keep the session's `workingDirectory` wire member. Only MCP and hook
payloads spell it `cwd`. The codec holds the other fixed spellings without
exposing their owning options on `SessionConfig`.

Validate provider config locally without executing a command, checking
remote files, or accessing credentials. A valid configuration does not
imply that the connected runtime supports that provider. Preserve the
runtime's authority over provider availability and credential precedence.

## Consequences

This change does not issue create, resume, or message RPCs. The codec's
feature check selects event correlation when `sendAndWait` is not
advertised, with no probe. Later callers handle the RPC lifecycle and
subscribe `OnEvent` before create. No schema change is needed.
