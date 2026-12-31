# Configure a .NET SDK connection

See [session configuration](session-configuration.md) for options that apply
to individual sessions.

Applications that supply an in-process host bridge can use
`InProcessConnectionOptions.EncodeHostArguments` to encode the UTF-8 argument
array for host start. Set `ContainmentHelperPath` to override the packaged
helper with an absolute path. Leave it unset to use `galaxy-runtime` beside
the runtime library. The helper must report the same runtime version.
This option does not apply to `GalaxyClient`'s stdio, TCP, or URI transports.

`GalaxyClient` construction validates configuration only; it does not start
a runtime, open a connection, or read the filesystem or environment. The
application creates a private, absolute data directory before starting an
owned runtime. Neither the SDK nor the runtime creates this directory.

```csharp
using Galaxy.Sdk;

var client = new GalaxyClient(new GalaxyClientOptions
{
    DataDirectory = absolutePrivateDataDirectory,
    Connection = RuntimeConnection.ForStdio(path: runtimePath),
    ApplicationName = "my-application",
    ApplicationVersion = "1.0"
});

try
{
    await client.StartAsync();
    var ping = await client.PingAsync();
    Console.WriteLine(ping.ProtocolVersion);
}
finally
{
    await client.ForceStopAsync();
}
```

Concurrent `StartAsync()` calls share the handshake. Once connected,
`RuntimeConfiguration`, `Features`, and `ContractDigest` reflect what the runtime reported. Use
`ForceStopAsync()` to close the connection and kill the owned runtime without
sending any RPC. Use `CallAsync()` for raw RPCs when you need the wire error
rather than a feature wrapper's typed error. Requests, including the startup
handshake, time out after 60 seconds. A handshake timeout triggers startup
cleanup. Once connected, a timeout ends the wait without cancelling runtime work.

| Connection | Configuration | Ownership |
| --- | --- | --- |
| Default or `RuntimeConnection.ForStdio()` | Optional executable path, runtime arguments, child environment, framing | Owns a child |
| `RuntimeConnection.ForTcp()` | Same options as stdio, plus a port and connection token. Missing port or `0` requests an ephemeral port. The SDK generates a fresh token per launch unless you supply a nonempty one. | Owns a child |
| `RuntimeConnection.ForUri("localhost:8080")` | `port`, `host:port`, `[ipv6]:port`, or `http://host:port`, with a port from 1 to 65535. A bare port uses `localhost`. `http://` is an alias for plaintext TCP, not HTTP; `https://` is rejected. Supply `connectionToken` if the listener requires it. | Attaches; never owns the runtime |

`RuntimeFraming.ContentLength` is the default. Set `RuntimeFraming.Ndjson`
explicitly when needed; an external listener must already use the selected
framing. Plain TCP does not encrypt the token or traffic. Galaxy's standalone
plain TCP listener is loopback-only. WebSocket and local-socket connections
are not supported by this SDK.

For an owned runtime, specify an absolute executable path with
`RuntimeConnection.ForStdio(path: runtimePath)` or
`RuntimeConnection.ForTcp(path: runtimePath)`. Launch uses the path as given;
a failure reports the OS error through
`GalaxyStartupException` and does not fall back. Bundled discovery is not
available yet. With no executable for the running target, launch fails before
spawn and names the target in `GalaxyStartupException`. The SDK does not search
`PATH` or read `GALAXY_RUNTIME_PATH`.
Extra arguments are passed before the SDK-generated launch flags. Owned TCP
accepts `--host value` or `--host=value` to select the loopback bind address.
A non-loopback address produces `GalaxyStartupException` with the runtime's
S01-015 diagnostic, even when the SDK supplies a connection token. The explicit
SDK framing selection takes precedence over any extra `--framing` flag.
The client `SecretStore` option supplies `--secret-store` for owned runtimes.
Only `memory` (the default) is currently available; selecting a different
store fails startup rather than falling back.

An owned runtime starts without sharing the application's terminal signals.
Stdio uses three pipes; owned TCP uses stdout and stderr and starts with EOF
on stdin. The runtime inherits only the standard streams and, on Unix, the
configured encrypted-file key descriptor, which must be open and numbered 3 or higher.
On Linux the key number must also be below the soft open-file limit. Without
a close-from spawn action, launch refuses to proceed if it cannot list or
isolate inherited descriptors. A concurrently opened descriptor
without close-on-exec can still escape that snapshot. On Windows, an unrelated
concurrent inherit-all launch can inherit the SDK's temporary child pipe
handles. Open application descriptors close-on-exec and handles non-inheritable.

`WorkingDirectory` defaults to the caller's current
directory at launch; the SDK checks that it is an enterable directory before
spawning. An explicit connection or client environment replaces inheritance
entirely, even if the map is empty. The SDK removes `GALAXY_ASKPASS_ENDPOINT`
and explicitly sets `GALAXY_RUNTIME_PROCESS_FILE_LOGGING` (`1` for
`FileLogging: true`; otherwise `0`). If set, `RuntimeMemoryLimitBytes` becomes
the child's `DOTNET_GCHeapHardLimit` in hexadecimal.

| Options | Rules |
| --- | --- |
| `DataDirectory`, `ConfigSources` | Absolute paths. Configuration sources are checked in order and must exist at startup. |
| `SecretStore` | Memory by default; may also be file, OS keychain, or encrypted file with a valid key source. DPAPI keys require Windows; file descriptor keys require a non-Windows platform. Key availability and unwrapping are checked at startup. |
| `ProxyMode`, `LogLevel`, `FileLogging` | Optional launch settings. The runtime supplies proxy and log-level defaults; file logging defaults to off for SDK launches. |
| `SessionIdleTimeoutSeconds`, `RuntimeMemoryLimitBytes` | Idle timeout is nonnegative; zero disables it. A supplied memory limit must be positive. |
| `WorkingDirectory`, `Env` | Child process settings; do not set `Env` together with `RuntimeConnection`'s `env`. Windows keys must be ASCII, are compared case-insensitively, and are uppercased for launch. Unix keys are case-sensitive with no ASCII restriction. |
| `ApplicationName`, `ApplicationVersion`, `IntegrationName`, `IntegrationVersion`, `Experimental` | Optional connection identity and experimental opt-in. |

An external runtime's launcher owns its configuration: do not set its data
directory, config sources, secret store, proxy mode, logging, idle timeout, or
memory limit. The constructor reports invalid options together as
`GalaxyClientOptionsException`. Read `Problems` for the individual messages.
Construction does not guarantee that the runtime can start, that a directory
is readable, or that a listener is reachable.

The package builds with .NET SDK 11 and targets .NET 8, .NET 10, .NET 11,
and .NET Standard 2.0. The three .NET target assets support trimming and
NativeAOT. The .NET 8 asset provides compatibility for existing consumers;
it does not extend .NET 8 runtime support. The internal RPC engine supports
JSON over Content-Length and NDJSON and does not log request or response
payloads.

## Client lifecycle

`StartAsync()` launches an owned runtime or attaches to an external one.
For owned TCP it waits up to 30 seconds for the readiness line on stdout,
then dials the bind address on the announced port. The default is IPv4
loopback, and a wildcard bind uses the same address family's loopback.
TCP socket connect gets ten seconds. An early child exit includes its
captured stderr; a readiness timeout includes up to 8 KiB each of stdout
and stderr. The SDK redacts its
owned TCP connection token from those diagnostics before capture or echo.
Owned runtime stderr is echoed with a `[galaxy-runtime]` prefix. Once connected,
use `PingAsync()` or `CallAsync()` to send requests.

On a runtime launched with `--replay`, `FinishReplayAsync()` calls
`replay.finish` and returns the replay report. The report has the
`matched` count, the integer request-message count and closest candidate of
each miss, and the number of recorded reply positions that no call used.
After it returns, every model call fails. A second call returns the same
report. Without the `replay` feature, the method throws
`FeatureUnavailableException` without sending a request.

`StopAsync()` returns a read-only list of errors; an empty list means a clean
stop. It asks only an owned runtime to shut down, with a ten-second reply
deadline. It closes stdio stdin or half-closes TCP, waiting up to ten seconds
for the peer to close before destroying the socket. If an owned child already
exited, TCP skips that wait. If the child is still running ten seconds after
the transport closes, the SDK requests termination and waits up to another
ten seconds. An unconfirmed exit is reported in the list. The client resets to `Disconnected`
but keeps the child and blocks a replacement start until exit is confirmed.
`DisposeAsync()` performs the same stop without returning the error list.
`ForceStopAsync()` skips the shutdown RPC and requests a hard kill.
Overlapping stops join the teardown already in progress.

An unexpected write failure on child stdin or TCP closes the connection and moves
the client to `Error`. Pending calls receive a transport error containing the
stderr tail captured at the time of failure.

## Session events

On a connected session, `On<T>(Action<T>)` subscribes to a generated event
type. Use `On<SessionEvent>` for all events. Dispose the returned subscription
to unsubscribe. Subscribers see events in wire order. Typed subscribers run
before all-event subscribers, in registration order within each group.
Broadcast handlers run independently: a blocked subscriber does not delay
handlers for later events. Callback failures are logged without interrupting
delivery.

The SDK delivers deltas in wire order before the corresponding final events.
Pass a buffer for the corresponding message or reasoning ID to
`SessionEventDeltas.TryAppend`. The final event's content is authoritative.
Subagent events reach subscribers but do not settle response waits.

Disconnecting a session fails pending response waits and cancels in-flight
tool invocations. An ordinary RPC response error exposes its code, message
and data as `GalaxyRpcException`; when the runtime provided `data.stack`,
that value is exposed as the exception's stack trace.

## Client and session methods

The client wraps `session.list` (`ListSessionsAsync`, where the
`WorkingDirectory` filter is sent as `cwd`), `session.getMetadata`,
`session.getLastId`, `session.setForeground`, `status.get` and `models.list`.
`OnLifecycle` subscribes to `session.lifecycle` notifications.

A session wraps `session.abort`, `session.getMessages` (`GetEventsAsync`),
`session.log` and `session.tools.set`. `client.Rpc` and `session.Rpc` expose
the generated proxies; the session proxy binds the session ID.

`DisconnectAsync(closeIfIdle)` sends `session.detach`, once more if the
runtime answers `success: false`. After a success the session object is
dead: `On`, every wrapper and `session.Rpc` throw
`SessionDisconnectedException` with the message `Session is disconnected`.
Concurrent disconnects share one operation; canceling a caller's wait does
not cancel the detach. After a detach times out, same-ID lifecycle calls
fail with a reconnect-required error while its reply is outstanding. A
late successful reply can still disconnect the session. Queued events are
still delivered, and disconnect does not wait for subscribers to finish.
The session stays on disk and can be resumed. See
[ADR-0219](../adr/0219-sdk-client-session-methods.md).

## Wire handshake

When speaking the wire protocol on a framed runtime connection, send
`connect` first. The reply reports
protocol version, runtime version, task kinds, JSON encoding, live framing,
available features, contract digest, and the launcher’s effective runtime
configuration. The live framing can differ from the launch framing.

Send `experimental: true` in `connect` to enable experimental methods.
`purpose: "mcp-server"` requires the opt-in in the same request. Without
opt-in, experimental methods and fields receive `-32020`
(`EXPERIMENTAL_NOT_ENABLED`). Use the returned features rather than probing
for optional methods. When `secrets` is available, `secrets.addFilterValues`
registers a batch of strings for process-lifetime redaction. A value larger
than 8 KiB or a batch that would exceed 1,024 registered values causes the
entire batch to fail.
