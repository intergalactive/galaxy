# ADR-0023: .NET SDK package, options validation, and errors

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

The SDK embeds in applications that may target older frameworks than the
runtime. Its constructor must reject malformed configuration before a client
can start a process or attach to a server. It must not silently pick up paths,
state, or configuration from the application's environment.

## Decision

- Build `Galaxy.Sdk` with G# for `net8.0`, `net10.0`, and `netstandard2.0`.
  The first two are trim- and NativeAOT-compatible. The compatibility target
  uses `Microsoft.Bcl.TimeProvider` and does not advertise trimming or AOT.
  Pin the AI and logging abstractions centrally. Pin the JSON package on
  targets where the AI abstractions require it so restore does not select an
  older transitive patch. The .NET 10 target uses the shared framework's JSON
  implementation.
- `GalaxyClient` snapshots the [explicit options](../sdk/connections.md) and
  validates shapes and conflicts in a stable order. Nullable launch options
  preserve absence versus explicit defaults such as `FileLogging = false`.
  Preserve raw environment entries until validation finishes so null keys and
  key collisions are reported alongside other problems. Path and address
  checks are lexical only; Windows UNC roots require both server and share,
  and extended drive roots require a backslash after the colon. Existence,
  permissions, DNS, process startup, and token generation are deferred. Extra
  runtime arguments are checked as strings, not parsed a second time as runtime
  flags.
- The client owns the validated connection configuration. Launchers consume
  the launch snapshot or the parsed external address; the JSON-RPC engine
  uses `RpcErrors` for wire errors. The handshake consumes the four public
  application/integration identity fields. Connection-scoped callback and
  session registries belong to the client lifecycle, not its options. The
  generated layer will sit on top of the engine using the transport seam from
  [ADR-0007](0007-generated-contracts.md). This package does not reference the
  current .NET 11-only runtime or contract assembly. No launcher, handshake,
  or generated client calls are introduced in this slice.
- Own SDK failures derive from `GalaxyError`, except the options exception,
  which must derive from `ArgumentException`. Keep `TimeoutException` and
  `OperationCanceledException` as standard .NET exceptions. Map wire
  `-32800` to cancellation and well-formed `-32020` to the typed experimental
  error. Preserve the code, message, and independently owned JSON data for
  other wire errors, including experimental errors with undecodable strings.
  Do not invent a wire timeout code; the SDK observes its own deadlines.
- Define the protocol-client timings in `SdkTimeouts`. Each client has an
  internal `TimeProvider` defaulting to `TimeProvider.System`; tests may
  replace it without adding a public option or changing a process-wide clock.
  An internal recovery-supervisor seam separates unexpected connection loss
  and deliberate shutdown from the later recovery implementation.

## Alternatives considered

Use C# for the package if G# cannot target the compatibility framework.
The compiler did build against all three reference sets. Gsharp.NET.Sdk
0.6.85 selects single-target language targets for its outer build, causing
MSBuild to look for .NET Framework 4.0 references there. Set the outer build's
`LanguageTargets` to the standard MSBuild cross-targeting targets instead.
Also opt out of the unused G# runtime helpers compiled for .NET 10; otherwise
they produce assembly version conflicts on .NET 8. Neither adjustment
changes the per-target compiler or suppresses warnings.

## Verification

The [SDK tests](../../test/Galaxy.Sdk.Tests/) cover validation, option
snapshots, error mapping, and the timeout table. The
[executable consumer](../../test/Fixtures/SdkTrimProbe/) roots the SDK
assembly so trim analysis is not limited to the public calls it exercises.
For example, on Linux x64:

```sh
export DOTNET_ROOT="$HOME/.dotnet" PATH="$HOME/.dotnet:$HOME/.local/bin:$PATH"
dotnet build src/Galaxy.Sdk/Galaxy.Sdk.gsproj -c Release
dotnet publish test/Fixtures/SdkTrimProbe/SdkTrimProbe.csproj -c Release -f net10.0 \
  -r linux-x64 -p:PublishAot=true -p:TrimMode=full --artifacts-path artifacts/sdk-aot
strace -f -e trace=%file,%network,%process,write \
  artifacts/sdk-aot/publish/SdkTrimProbe/release_linux-x64/SdkTrimProbe
```

The probe must exit successfully with no filesystem, network, or process
calls between its `constructing SDK clients` and `constructed SDK clients`
markers. Replace `PublishAot=true` with `PublishTrimmed=true` and use a separate
artifacts directory to verify IL trimming without NativeAOT.
