# S10: Kestrel Slim TLS 1.2/1.3 and WebSockets under NativeAOT

- **Spike:** S10
- **Overall Verdict:** `go`
- **Toolchain:** `.NET SDK 11.0.101`, `Gsharp.NET.Sdk 0.6.85`, `Microsoft.AspNetCore.App 11.0.1`
- **CI Run:** https://github.com/intergalactive/galaxy/actions/runs/50096543608

## Summary

Select **Kestrel slim** (`WebApplication.CreateSlimBuilder` + `UseWebSockets` + plain `RequestDelegate` via `RunExtensions.Run`) for Galaxy's TLS and WebSocket server; a custom raw `Socket` + `SslStream` + HTTP upgrade parser is not needed. All eight native targets passed **28/28** tests each (JIT + NativeAOT across Release and Debug+`GalaxyTestHooks=true` server builds) in CI run `50096543608`, with **0 warnings and 0 errors** (including zero `IL2xxx`/`IL3xxx` diagnostics).

For S7 size accounting, the stripped Release `linux-x64` NativeAOT executable (`Spike.S10.KestrelWs`) measured **11,822,576 bytes (11.275 MiB)**, excluding separate debug symbols. Following this CI run, `IdleStream` was hardened with monotonic idle-episode tracking (`idleEpisode`) so a queued ping superseded by an inbound read under a paused writer is discarded instead of bursting, with a deterministic regression test bringing the local Linux x64 suite to **29/29** passing. See [FINDINGS.md](FINDINGS.md) for the full generator comparison, wire observations, and reproduction commands.

## Target Verdicts

| RID | Verdict | CI Run | Notes |
| --- | --- | --- | --- |
| `linux-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096543608/attempts/1 | 28/28 passed (91 s); default backend verified TLS 1.2, TLS 1.3, TLS 1.1 refusal, PEM chain, and idle liveness (JIT + NativeAOT). |
| `linux-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096543608/attempts/1 | 28/28 passed (115 s); default backend verified TLS 1.2, TLS 1.3, TLS 1.1 refusal, PEM chain, and idle liveness (JIT + NativeAOT). |
| `linux-musl-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096543608/attempts/1 | 28/28 passed (139 s) in `alpine:3.21`; JIT + NativeAOT Release and Debug+Clock servers. |
| `linux-musl-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096543608/attempts/1 | 28/28 passed (127 s) in `alpine:3.21`; JIT + NativeAOT Release and Debug+Clock servers. |
| `osx-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096543608/attempts/1 | 28/28 passed (267 s); SecureTransport default for TLS 1.2/PEM chain + isolated `Network.framework` child-process probe for TLS 1.3. |
| `osx-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096543608/attempts/1 | 28/28 passed (129 s); SecureTransport default for TLS 1.2/PEM chain + isolated `Network.framework` child-process probe for TLS 1.3. |
| `win-x64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096543608/attempts/1 | 28/28 passed (126 s); Schannel verified TLS 1.2, TLS 1.3, TLS 1.1 refusal, PEM chain, and idle liveness (JIT + NativeAOT). |
| `win-arm64` | `pass` | https://github.com/intergalactive/galaxy/actions/runs/50096543608/attempts/1 | 28/28 passed (196 s); Schannel verified TLS 1.2, TLS 1.3, TLS 1.1 refusal, PEM chain, and idle liveness (JIT + NativeAOT). |

## macOS TLS Backend Trade-off (P22/P23)

Across both `osx-x64` and `osx-arm64`, `.NET 11.0.1` `SslStream` presents an important backend trade-off:

- **Default (`System.Net.Security.UseNetworkFramework=false`, Apple SecureTransport):** Delivers PEM `IntermediateCertificates` chains reliably, but caps `Tls12 | Tls13` negotiation at TLS 1.2 and throws `PlatformNotSupportedException` for explicit `SslProtocols.Tls13`.
- **Opt-in (`DOTNET_SYSTEM_NET_SECURITY_USENETWORKFRAMEWORK=1`, Apple `Network.framework`):** Enables negotiated TLS 1.3 and WebSocket upgrade (verified on both macOS RIDs via isolated server and client child processes), but `SafeDeleteNwContext` does not transmit `IntermediateCertificates` and unclean EOF can raise a bare `IOException` without an inner `SocketException`.

P22/P23 must not blindly enable `Network.framework` globally where intermediate PEM chains are required; keep the trade-off explicit when configuring macOS TLS listeners.

## Verified Behavior

- **TLS and certificates:** Both self-signed ECDSA P-256 (397-day validity on injected clock, `CN=galaxy-<hostname>`, localhost/hostname/loopback/public-url SANs) and leaf-first PEM chains served HTTPS `/health` (200) and 1,000 ordered `galaxy.jsonrpc.v1` JSON-RPC text echoes including split multi-byte UTF-8 frames without client certificates. TLS 1.1 was refused on all targets.
- **Upgrade validation and secret-safe logging:** Case-insensitive scheme/host + exact-port Origin allowlist (403 + `Connection: close` on mismatch or duplicate `Origin`; missing `Origin` allowed), mandatory `galaxy.jsonrpc.v1` subprotocol (400 on mismatch), and zero request-target/token leakage in stdout/stderr at `Trace`, `Debug`, and `Information` with framework log providers cleared.
- **Deterministic idle liveness:** Built-in `WebSocketOptions` keepalive lacks clock injection and still aborts on post-ping text without a pong. Wrapping the upgraded stream with `IdleUpgrade`/`IdleStream` enforces a 30 s ping / 60 s abort deadline on injected `TimeProvider` reset by any inbound data or control frame, cancels pings before graceful `CloseOutputAsync`, and discards superseded queued pings across idle episodes under writer backpressure.

## G# Gaps

No planned slice requires typed minimal-API mapping or the Request Delegate Generator. Kestrel slim with a plain `RequestDelegate` builds and publishes under NativeAOT with 0 warnings and 0 errors (zero `IL2xxx`/`IL3xxx` diagnostics).

| Gap | Upstream issue | First waiting slice | S10 workaround |
|---|---|---|---|
| `gsgen 0.6.85` fails to load the .NET 11 ASP.NET Core source generators (`GS9203`). Without interception by the Request Delegate Generator, typed minimal API `MapGet` fails NativeAOT with `IL2026` and `IL3050`. | [DavidObando/gsharp#6593](https://github.com/DavidObando/gsharp/issues/6593) | None | Use a plain `RequestDelegate` with `RunExtensions.Run`, disable the Request Delegate Generator, and exclude `Microsoft.AspNetCore.App.SourceGenerators` and `Microsoft.Extensions.Validation.ValidationsGenerator` in the project file. See the [generator comparison](FINDINGS.md#listener-and-generator-comparison). |
