# S10 — Kestrel slim with TLS and WebSockets

**Decision (2026-12-17, Linux x64): use Kestrel slim with a plain `RequestDelegate`.**
G# SDK 0.6.85 and .NET SDK 11.0.101 (runtime 11.0.1) built and ran the
[listener](Spike.S10.KestrelWs/Program.gs) under JIT and NativeAOT. The final
builds and publishes emitted **zero warnings and zero errors**, including no
`IL2xxx` or `IL3xxx` diagnostics. For S7, the stripped Release `linux-x64`
NativeAOT executable was **11,822,576 bytes (11.275 MiB)**, excluding the
separate debug symbols. This is the whole spike, not Kestrel's incremental cost.

## Listener and generator comparison

| Experiment | Local result |
| --- | --- |
| `CreateSlimBuilder` + `UseWebSockets` + `RunExtensions.Run` | Worked with `Microsoft.AspNetCore.App` and no Web SDK, generated routes or reflection-based JSON. |
| Typed minimal API | Replacing the terminal delegate with `let handler Func[string] = () -> "ok"` and `let _ = app.MapGet("/health", handler)` and publishing with `-p:EnableRequestDelegateGenerator=true` produced `GS9203` loading the C# Request Delegate Generator. The unintercepted `MapGet(IEndpointRouteBuilder,String,Delegate)` failed NativeAOT with `IL2026` and `IL3050`. |
| Raw `Socket` + `SslStream` + HTTP upgrade parser | Not required or benchmarked: Kestrel handled TLS, HTTP/1.1 upgrade and WebSocket framing. No raw-listener size claim. |

The [server project](Spike.S10.KestrelWs/Spike.S10.KestrelWs.gsproj) disables
the unused request generator and excludes just two other C# generators that
`gsgen` could not load (`Microsoft.AspNetCore.App.SourceGenerators` and
`Microsoft.Extensions.Validation.ValidationsGenerator`). It neither suppresses
IL diagnostics nor relaxes the repository's warning policy. MSBuild reported
`IsAotCompatible`, `IsTrimmable`, `EnableTrimAnalyzer` and `EnableAotAnalyzer`
true, and `JsonSerializerIsReflectionEnabledByDefault` false.

## macOS TLS backend choice for P22/P23

The .NET **11.0.1** runtime review identified a trade-off for both `osx-x64`
and `osx-arm64`. These are platform findings, not macOS execution results
from the Linux checkout:

| `System.Net.Security.UseNetworkFramework` | `SslStream` behavior on macOS |
| --- | --- |
| `false` (default, Apple SecureTransport) | `Tls12 \| Tls13` is capped at TLS 1.2. Explicit `SslProtocols.Tls13` throws `PlatformNotSupportedException`. PEM intermediates can be sent. |
| `true` (Network.framework) | TLS 1.3 is available, but `SafeDeleteNwContext` does not send `IntermediateCertificates`. Unclean EOF can raise a bare `IOException` without an inner `SocketException`. |

Do not enable Network.framework globally and assume it preserves chain delivery.
The [TLS tests](Spike.S10.Tests/ListenerTests.gs) keep TLS 1.1 refusal, TLS 1.2
and the PEM chain check on the default backend. On macOS only, the TLS 1.3
probe starts a fresh self-signed server and a fresh client, both with
`DOTNET_SYSTEM_NET_SECURITY_USENETWORKFRAMEWORK=1`, before either initializes
TLS. It requires negotiated TLS 1.3 and a successful WebSocket upgrade. Linux
and Windows use the default server and client for all three protocol versions.
The [wire peer](Spike.S10.Tests/WirePeer.gs) accepts the additional bare EOF
exception only on macOS.

## Wire observations

The [xUnit 2 project](Spike.S10.Tests/Spike.S10.Tests.gsproj) ran **28/28**
cases (12 per server form plus four in-process stream cases, no skips). The
driver launches four isolated server builds. Nine cases per form use Release;
the certificate-time, idle-deadline and Close-race cases use Debug `GalaxyTestHooks=true`
siblings, including a native publish, as required by
[ADR-0002](../../docs/adr/0002-deterministic-test-harness-and-clock-hook.md).

- [TLS and echo](Spike.S10.Tests/ListenerTests.gs): on each form, both generated
  and PEM credentials served HTTPS `/health` (200) and 1,000 ordered JSON-RPC
  text echoes over `wss` with `galaxy.jsonrpc.v1`. Batches of ten included a
  fragmented UTF-8 character. The spike echoes complete text messages up to
  64 KiB; it does not dispatch RPC calls. The PEM peer saw the expected leaf
  and intermediate. The generated ECDSA P-256 certificate had the injected
  start time, a 397-day lifetime, `CN=galaxy-<hostname>`, and SANs for the
  hostname, `localhost`, `127.0.0.1` (also the bound address), `::1` and the
  optional public host. TLS 1.2 and 1.3 negotiated without client certificates.
  TLS 1.1 failed; an independent TLS 1.1-only OpenSSL client received
  `TLSV1_ALERT_PROTOCOL_VERSION` from both forms.
- [Upgrade and logging](Spike.S10.Tests/UpgradeTests.gs): allowed origins
  matched scheme and host without case sensitivity and required the same port;
  missing Origin passed. Disallowed or multiple origins returned 403 and
  closed. The wrong subprotocol returned 400. Framework log providers were
  removed. Captured stdout and stderr contained the readiness address and
  zero canary occurrences at Trace, Debug and Information, including successful
  and denied upgrades, plain requests and a canary in the path.
- [Idle and runtime probes](Spike.S10.Tests/LivenessTests.gs): a TLS test peer
  that does not automatically pong observed a real ping at 30 s of injected
  idle time and a transport abort at 60 s. Data and control traffic reset the
  deadline, including data received after a ping. Racing Close with the 30 s
  tick produced no ping after Close. A paused writer also verified that Close
  or disposal discards an already queued ping and that a pending ping is
  cancelled on Close or request abort.

**The runtime's 1 s interval / 1 s timeout pair passes the two basic probes,
but not the full reset rule.** With `--keepalive-probe`, text every 100 ms
for three seconds produced no ping. Silence then produced a ping and a
transport close. In a separate run, text resumed after the ping and was
echoed, but without the matching pong the runtime still aborted. In a timed
sample with repeated post-ping text, the ping arrived at 1.25 s and the
connection reset at 2.57 s (JIT) or 2.26 s (NativeAOT) from upgrade.
`WebSocketOptions` also has no injected clock. The default
[upgrade wrapper](Spike.S10.KestrelWs/IdleUpgrade.gs) therefore observes
inbound stream reads, including pongs hidden by `ReceiveAsync`. The
[idle stream](Spike.S10.KestrelWs/IdleStream.gs) starts the ping outside its
state lock, rechecks shutdown after acquiring the writer and cancels ping work
before `CloseOutputAsync` or on disposal. Kestrel still owns the HTTP handshake.

## Reproduce locally

From the repository root with the [Linux prerequisites](../../ci/runners.md)
and pinned SDK installed:

```bash
export DOTNET_ROOT="$HOME/.dotnet" PATH="$HOME/.dotnet:$HOME/.local/bin:$PATH"
dotnet test spikes/S10-kestrel-ws/Spike.S10.Tests/Spike.S10.Tests.gsproj -c Release
dotnet publish spikes/S10-kestrel-ws/Spike.S10.KestrelWs -c Release -r linux-x64 -p:PublishAot=true
stat -c %s spikes/S10-kestrel-ws/Spike.S10.KestrelWs/bin/Release/net11.0/linux-x64/publish/Spike.S10.KestrelWs
```

Run that executable to print the ephemeral `https://127.0.0.1:<port>` address.
Supply `--public-url https://external.example` for an extra generated SAN,
or `--tls-cert chain.pem --tls-key key.pem` for a leaf-first PEM chain.
Repeat `--ws-allowed-origin https://client.example:9443` to add origins.
The [matrix caller](../../.github/workflows/spike-s10.yml) is configured but
was not run; other RIDs remain unverified.
