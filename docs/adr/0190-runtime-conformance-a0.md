# ADR-0190: Gate the a0 runtime conformance scenario in native test legs

- **Status:** Accepted
- **Date:** 2026-12-28

## Decision

Run `replay-001` (`p03-a0`) against the built runtime over SDK-managed stdio.
Reuse the runner's containment, NDJSON protocol, and JUnit reporting. The
runner sets the executable path and offline argument, and the .NET driver
maps the absolute recording path and replay mode through SDK testing options
(spec 16 §12.5.2 and §12.6). Use raw RPC steps so the runtime tier does not
depend on typed SDK session operations. The SDK's public notification API
requires a typed session, so raw-created sessions use an internal observation
tap in the .NET driver. This is a temporary exception to the public-API-only
driver contract (spec 16 §12.6f item 2). The tap only enqueues notifications;
it does not replace event delivery or run callbacks on the SDK reader. The
subprocess and both test-build paths compare the complete notification window
from session creation through the settled turn against one canonical
event/correlation golden (spec 00 §8 item 2). The scenario's `eventGolden`
waits explicitly after the send for the first `session.run_settled`; stop
operations do not wait implicitly. Both paths verify notification routing
against the create result. The separate `golden` event-type array remains
available as defined by spec 16 §12.6.

The test-build companion asserts the existing request golden and zero provider
dials in replay. The live-path companion starts an ephemeral IPv4 loopback
HTTP server and serves the Anthropic renderer's SSE bytes from the same
recording. It runs offline without replay, checks the same turn sequence, and
requires exactly one loopback dial and zero DNS lookups. The test fixture
masks the block boundary before publishing the system prompt and checks for a
replay miss and a failed event golden. Spec 16 §12.5.4 intentionally normalizes system
text, so rewording alone would not demonstrate a replay miss. The subprocess
scenario also checks that changing the user request produces a replay-specific
`session.error` and fails the golden.
Recording and re-recording (spec 16 §12.5.6) are not part of this slice.

## CI

The required `p03-a0` result is a group of ordinary xUnit cases in
`Galaxy.Conformance.Tests` and `Galaxy.Base.Tests`, not a new Actions job.
Every selected per-RID native leg runs these cases in the existing solution
test invocation. They are not clean-build-only tests, so they also run on
secondary legs. Their failures fail `build-and-test` and therefore the
required `gate`. The existing per-RID checkpoint collector requires exactly
one passing TRX result for each of the five a0 facts; `gate` requires that
evidence from every selected RID. PRs retain the reduced RID set under the
existing classification and RID-selection policy
([ADR-0183](0183-default-pr-rids-for-managed-work.md)); existing product classification
already selects the native matrix for runtime source changes, and component
shadow remains advisory. Runtime edits do not force macOS selection on PRs;
main, product nightly, and manual runs provide macOS a0 coverage. There is no
new runner allocation.
