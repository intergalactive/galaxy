# ADR-0151: Per-call assistant usage

- **Status:** Accepted
- **Date:** 2026-12-26

## Decision

Finalize ephemeral usage at the dispatch boundary, independently of whether
the reducer returns a completion. A response starts with its first body byte,
not its headers. That lets a cut stream publish the counts its reducer received
without producing an assistant message, and lets a bodyless rejection publish
no usage at all. Retries publish independently but retain the turn's logical
API call ID, matching the completion they account for.

Await the session's usage sink after live chunk delivery and before returning
the completion to the turn driver for durable publication. Do not infer token
counts or local-server processing times from client observations. Client
latencies measure the reducer's token events; they are separate from server
prefill and decode timings.

At publication, omit optional fields that cannot be safely redacted and
still meet the contract. If usage creation or publication fails, record a
fixed diagnostic and continue with the original call outcome. Omit an
undecodable provider finish reason without discarding reported counts.

## Update (2026-12-27): response provenance

Hook-supplied responses are `synthetic` unless a replay response already carries
`replay`. Forwarding the request to the live provider leaves `responseOrigin`
absent. The runtime uses the same optional, experimental field on
`assistant.usage` and `model.call_failure`, independently of `source` and
`initiator`. A started body produces usage, marked partial if the attempt fails
or is cancelled. A bodyless rejection produces only a failure event, and
cancellation before substitution produces neither. Substitution does not set
the provider-write marker, and non-live usage does not enter shutdown metrics.
