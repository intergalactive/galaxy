# ADR-0219: SDK client methods, session methods and disconnect

- **Status:** Accepted
- **Date:** 2026-12-30
- Slice: P03.125

The .NET SDK gains the stable client and session wrappers of 16 §8.1, §8.2
and §9.3, the generated `Rpc` proxies, and `DisconnectAsync`. Each wrapper
sends one protocol method and maps its result. Some wrappers already
existed: `GetStatusAsync` and `ListModelsAsync` (P03.81),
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
notifications that arrive after it is registered. As 02 §7.6 requires, a
notification whose `type` or `sessionId` is not a string is ignored.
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
session is disconnected.

## Disconnect

`DisconnectAsync` sends `session.detach {sessionId, closeIfIdle?}`. If the
runtime answers `success: false`, it sends the request once more (02 §7.3).
After a success, the SDK removes the session from client routing and marks
the object dead. A dead session fails its pending response waits and
cancels its running tool invocations.

A disconnected session raises the new `SessionDisconnectedException`, a
`GalaxyError` whose message is S16-027, `Session is disconnected` (16 §16.5).
This applies to `On`, `SendAsync`, `SetToolsAsync`, the wrappers and `Rpc`. It
replaces the earlier `InvalidOperationException`. The conformance driver maps
the exception to error kind `disconnected`.

## Interim choices

These choices are **interim** until the spec owner decides them:

- **Failed disconnect.** If the second detach also answers `success: false`,
  `DisconnectAsync` throws a `GalaxyError` carrying the runtime's `error`,
  and the session stays live so that the caller can retry. A transport
  error propagates the same way. 16 §8.2 does not say what happens after
  the retry.
- **`workspaceId`.** 16 §8.1 lists a `workspaceId` filter, but the
  `session.list` schema has no such field, so `SessionListOptions` omits it.
- **Timestamps.** A `session.list` or `session.getMetadata` timestamp that
  does not parse raises `GalaxyProtocolException`. A lifecycle timestamp that
  does not parse drops `metadata`, just as a missing timestamp does.
- **Unknown lifecycle types.** A lifecycle `type` outside the three known
  values is still delivered to all-type handlers.
- **Abort result.** `AbortAsync` returns the runtime's result rather than
  throwing on `success: false`. 16 §9.3 defines no error for it.
- **Experimental wrappers.** `SetForegroundSessionIdAsync` and `LogAsync`
  carry `@Experimental("GALAXY0001")`, matching their methods' stability.
