# ADR-0219: SDK client methods, session methods and disconnect

- **Status:** Accepted; interim choices pending
- **Date:** 2026-12-30
- Slice: P03.125

The .NET SDK gains client and session wrappers, the generated `Rpc` proxies,
and `DisconnectAsync`. Each wrapper sends one protocol method and maps its
result. Some wrappers already existed: `GetStatusAsync` and `ListModelsAsync` (P03.81),
`SetToolsAsync` (ADR-0212), and the cached session properties from
`session.create`. This slice adds tests for `ListModelsAsync` and keeps the
other three unchanged.

## Client

| Wrapper | Method | Notes |
| --- | --- | --- |
| `ListSessionsAsync(SessionListOptions?)` | `session.list` | `WorkingDirectory` is sent as `cwd`; `GitRoot`, `Repository` and `Branch` are sent unchanged. Results map to `SessionMetadata`, with `DateTimeOffset` timestamps. |
| `GetSessionMetadataAsync(id)` | `session.getMetadata` | `null` when the runtime has no such session. |
| `GetLastSessionIdAsync()` | `session.getLastId` | `null` when there is none. |
| `SetForegroundSessionIdAsync(id)` | `session.setForeground` | Experimental and needs the `session` feature, like the method. |
| `OnLifecycle([type,] handler)` | `session.lifecycle` notification | Returns an `IDisposable`. |
| `Rpc` | any server-scope method | A `ServerRpcProxy` over the current connection. |

The connection reader only parses and enqueues lifecycle notifications.
One dispatcher per client runs handlers in wire order, outside the client
lock and without the reader's `Activity`. A handler sees only
notifications that arrive after it is registered. A notification whose `type`
or `sessionId` is not a string is ignored.
`metadata` is dropped unless both `startTime` and `modifiedTime` are
present. A `summary` that is not a string is dropped, and handler
exceptions are logged and swallowed.

## Session

| Wrapper | Method | Notes |
| --- | --- | --- |
| `AbortAsync()` | `session.abort` | Returns the runtime's `{success, error?}`. |
| `GetEventsAsync()` | `session.getMessages` | The persisted events, typed. |
| `LogAsync(message, SessionLogOptions?)` | `session.log` | Experimental and needs the `session` feature. `Level` is `Info`, `Warning` or `Error`; returns the event ID. |
| `Rpc` | any session-scope method | A `SessionRpcProxy` bound to the session ID. |
| `DisconnectAsync(closeIfIdle?)` | `session.detach` | See below. |

## Proxies

The generated proxies talk to an `IContractRpcTransport`. The SDK adapts
it to its request engine. A proxy cancels a call by notifying
`$/cancelRequest` with its own request ID. The adapter maps that ID to the
engine call, and the engine then sends the wire cancel for the real request.
The adapter sends only requests; `Register` and any other notification
throw `NotSupportedException`. A session proxy fails with S16-027 once its
session is disconnected. Generated server lifecycle calls share the per-ID
initialization lock. Optional proxy calls check the negotiated contract
feature and translate method-not-found errors to `FeatureUnavailableException`.

## Disconnect

`DisconnectAsync` sends `session.detach {sessionId, closeIfIdle?}`. If the
runtime answers `success: false`, it sends the request once more.
Concurrent callers share the in-flight disconnect, using the first caller's
options. Canceling a caller's wait does not cancel the shared detach.
Detach and initialization for the same ID use the same lock until the
runtime replies. If an admitted detach times out, queued and later
lifecycle calls for the same ID fail with a reconnect-required error until
the detach settles. A late success still seals the session without changing
the caller's timeout result.

Graceful client stop detaches sessions before runtime teardown. Each stop
attempt includes the immediate retry on `success: false`, within the shared
stop deadline. During this phase, only session events from the stopping
connection are routed. After a successful detach, the SDK removes the
session from routing and marks the object dead. Running tool invocations
are canceled, but queued events are still delivered. Disconnect does not
wait for subscribers; once the queue drains, subscriptions close and
pending response waits fail.

A disconnected session raises the new `SessionDisconnectedException`, a
`GalaxyError` whose message is S16-027, `Session is disconnected`.
This applies to `On`, `SendAsync`, `SetToolsAsync`, the wrappers and `Rpc`.
The conformance driver maps the exception to error kind `disconnected`.

## Interim choices

These choices are **interim** until the spec owner decides them:

- **Disconnected operations.** `SessionDisconnectedException` replaces the
  earlier `InvalidOperationException`.
- **Failed disconnect.** If the second detach also answers `success: false`,
  `DisconnectAsync` throws a `GalaxyError` carrying the runtime's `error`,
  and the session stays live so that the caller can retry. A transport
  error propagates the same way.
- **`workspaceId`.** The `session.list` schema has no `workspaceId` filter,
  so `SessionListOptions` omits it.
- **Timestamps.** A `session.list` or `session.getMetadata` timestamp that
  is not a valid wire date-time raises `GalaxyProtocolException`. An invalid
  lifecycle timestamp drops `metadata`, just as a missing timestamp does.
- **Unknown lifecycle types.** A lifecycle `type` outside the three known
  values is delivered only to all-type handlers.
- **Abort result.** `AbortAsync` returns the runtime's result rather than
  throwing on `success: false`.
- **Experimental wrappers.** `SetForegroundSessionIdAsync` and `LogAsync`
  carry `@Experimental("GALAXY0001")`, matching their methods' stability.
