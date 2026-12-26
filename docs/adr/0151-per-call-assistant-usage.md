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
