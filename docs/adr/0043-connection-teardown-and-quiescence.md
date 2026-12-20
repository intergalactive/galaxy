# ADR-0043: Connection teardown and callback quiescence

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

The protocol orders connection teardown independently of the delivery guarantee
in the hosting contract. Cancelling a shared lifetime
before cleanup can stop the writer too early. Waiting for all requests before
cleanup can instead leave a request waiting on work that cleanup must release.
An in-process host also needs a positive acknowledgement before reclaiming
callback state, even if the runtime already removed the protocol connection.

## Decision

- The framed reader owns the teardown sequence. It drains decoded notifications,
  cancels requests, and gives clean EOF its 25 ms grace. It then invokes engine
  cleanup once, rejects and latches callback requests, and gives request drain and
  writer flush independent budgets on clean EOF. Reader, notification worker,
  requests and writer have separate stop signals. A fault or timeout in cleanup
  cannot skip callback rejection or writer shutdown. A timed-out cleanup stays
  owned and reports its eventual outcome through the same diagnostics hook.
  A callback the writer never accepts fails immediately with connection
  inactive (`-32096`); callbacks already queued retain the teardown order.
  Notification-handler faults stay visible to the task owner without stopping
  serial dispatch. The bounded notification drain also joins cancellation
  handlers that bypass the serial worker in the public asynchronous API.
  The action-based dispatcher has no worker; disposing a retained non-request
  message settles it in the same bounded notification drain, before request
  cancellation on either clean or unclean shutdown.
- The runtime claims one close reason. A fatal response still uses its existing
  bounded drain of decoded replies before it seals the writer with the final frame.
  At fatal input close, reject callback waiters and start owned cleanup before
  waiting for decoded replies that may depend on them. The common teardown
  observes that cleanup without restarting it; a concurrent close cannot
  displace the first decision.
- Claiming close fences new attachments and registrations under the
  engine's session gate, even while decoded requests can still reply. Cleanup removes
  the closing connection's registrations, preserves shared sessions, and does not
  trigger reaping from borrowed attachments, supervised hosts or connections
  that were ineligible to own sessions when they claimed close.
  An active connection's live owning attachment (including a supervised host)
  still prevents another connection's cleanup from reaping the shared session.
  A token-free attachment can count for cleanup without granting owner-only
  routing authority, which still requires authentication.
  Session shutdown remains owned by the session. Attachment transition types do
  not introduce session protocol behavior, and the token state does not install
  a handshake or a token provider.
- Closing signals the connection lifetime token synchronously. Callbacks run
  asynchronously; teardown and engine shutdown wait at most the five-second
  cleanup budget from that signal, using the transport clock when framed and
  the engine clock otherwise. Timeout reporting runs outside the shutdown
  join, and late faults are observed without failing shutdown. Owned request
  and callback waits unregister cancellation handlers without waiting for a
  running handler. Blocking on engine shutdown from a lifetime
  callback is unsupported; the deadline bounds the wait even when a callback
  runs on a different synchronization context.
- Managed in-process connections use the same Content-Length reader and ordered
  writer. Close calls expose wait results asynchronously. Neither can wait from
  its own callback. Protocol record removal and host acknowledgement are
  separate; an ID retains a close record until a successful report. Of
  concurrent waiters, only the one that removes that record reports success.

## Amendment: writer join and open-kind drain

The decision in [issue #116](https://github.com/intergalactive/galaxy/issues/116)
supersedes the interim mixed-close rule below.

- Step 6's five-second flush deadline bounds teardown's wait, not delivery on
  tracked connections. Step 7 seals the writer against new frames and cancels
  it only for untracked connections, discarding buffered traffic.
- After sealing, teardown waits at most five seconds for the writer to end.
  The phase order is `writer_join`, then `writer_join_complete` or
  `writer_join_timed_out`, then `writer_shutdown_complete`, then `complete`.
  After a timeout, transport teardown returns while the writer remains owned.
  The last two phases are deferred until the writer ends, and its late end is
  logged. Writer phases are delivered in order off the teardown path; a
  diagnostics listener cannot delay transport cleanup or quiescence. The
  flush and join deadlines compare the writer's terminal timestamp with the
  cutoff, independently of when its owner publishes task completion.
- The open kind determines delivery regardless of which close API comes first.
  A connection opened with `connection_open_tracked` keeps delivering every
  accepted frame, even past the flush deadline. For an untracked connection,
  either close API fences new callbacks and discards undelivered frames.
  `connection_close` waits at most five seconds; `connection_close_and_wait`
  uses `timeout_ms`. Both return false while the writer is still running and
  retain the same close record so the host can retry.
- Cleanup checks the session's existing index of attached connections for a live
  owner, without scanning the process-wide connection table.

## Alternatives considered

Cancelling the writer with the reader loses valid replies at EOF. Waiting on the
writer from its own callback can deadlock. Removing the in-process ID with the
protocol record makes a late host unable to distinguish an already-quiescent
connection from an unknown one.

## Historical interim decisions

- The protocol specified a flush deadline but no writer-join budget or outcome
  for a sink that ignores cancellation. Bound the join to five seconds; seal
  the queue, discard buffered frames immediately, signal cancellation, and
  leave the in-flight task owned until it actually returns. Do not report
  `writer_join_complete` for an unfinished join.
- A tracked close's caller budget does not authorize dropping queued callbacks
  after a timeout. If tracked drain outlives the protocol flush deadline, leave
  the sealed writer owned, and let the host retry when it is quiescent.
- The hosting contract did not define mixed calls. The internal API used the
  first close decision to determine whether to drain. Native ABI entry points
  remain outside this change.
