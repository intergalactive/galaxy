# ADR-0182: Tool-phase sequencer

- **Status:** Accepted
- **Date:** 2026-12-28
- Slice: P03.85

## Decision

The phase consumes precomputed envelopes in insertion order, resets the
per-response throttle for root batches, and prepares the entire executable
batch before first-polling calls in model order. The offered inventory is
resolved once, using the existing dispatch precedence. `rg` and `grep` only
alias to a built-in search route. The phase boundary reads `TOOL_CALL_REPAIR`
from the resolved flag snapshot; it defaults off. P03.87 supplies that snapshot
when it connects the phase to the production turn loop. Repair applies only
to Claude and uses the advertised schema. Dispatch uses the
prepared name and arguments; the result envelope and assistant history retain
the original call. Alias and repair notes are appended in that order only
when dispatch occurred.

Calls publish to a completion queue; the consumer processes one result at a
time. History order is independent and uses occurrence positions, not tool-call
IDs. The caller supplies the assistant's occurrence order if it interleaves
precomputed and executable calls. Post-processing can return a message for an
occurrence; finalization appends queued messages after tool messages and
returns refreshes. Publication checks the turn token under the same admission
lock used to seal the queue, so a delayed cancellation callback cannot admit a
late result. Abort or the first processing failure seals the queue and cancels
workers and post-processing. The phase still delivers accepted results in
order using bounded callbacks, preserving the original envelope when
post-processing did not finish. It then joins outstanding dispatches and
propagates the abort or failure without finalizing. Precomputed results are
already accepted: the same drain policy delivers them in insertion order
before propagating an abort or failure without dispatching executable calls.
P03.86 owns event delivery
and how a post-processing error is rendered; later slices own conversation
repair and refresh producers.

File drivers supply the complete canonical write set, using the same path
resolution as the write, including symlinks, patch move destinations and
absolute paths in other workspace members. The sequencer does not infer
targets from one repository root or parse patch files. It reserves sorted,
deduplicated path sets atomically, in FIFO order for overlapping paths.
Independent paths can advance. Local path identity ignores case on Windows and
macOS, and a custom filesystem can supply its own comparer. Shell launches
with a busy explicit ID fail immediately; shell writes reserve their own FIFO
keys. Shell drivers remain responsible for IDs still running after a launch
has returned (for example, detached processes).

For runtime operations without their own timeout, the injected clock drives a
30,000 ms deadline from dispatch. A backend must honor cancellation so the
phase can join it rather than leave orphaned effects. External requests have
no generic deadline. Operations with explicit budgets, including `read_agent`
and its caller-selected wait, keep those budgets instead of the generic one.
This phase does not change external request
ownership or pending request IDs, and does not interpret glob patterns.

The [decision in #648](https://github.com/intergalactive/galaxy/issues/648)
assigns S08-177 to the generic deadline: `Tool execution timed out after 30000 ms.`
On expiry the phase cancels and joins the operation, then settles once with
`timeout` and a duration of 30,000 ms. Caller cancellation takes precedence.

## Open specification questions

- [intergalactive/galaxy#649](https://github.com/intergalactive/galaxy/issues/649):
  08 §7.2 does not define “plain string” for the array fallback. Here a string
  that starts with `[` or `{` after leading whitespace is treated as a
  container attempt; invalid or wrong-kind attempts remain unmodified rather
  than being wrapped as literal array items.
