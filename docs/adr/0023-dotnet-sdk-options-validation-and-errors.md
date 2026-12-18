# ADR-0023: .NET SDK package, options validation, and errors

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

The SDK embeds in applications that may target older frameworks than the
runtime. Its constructor must reject malformed configuration before a client
can start a process or attach to a server. It must not silently pick up paths,
state, or configuration from the application's environment.

## Decision

- Build `Galaxy.Sdk` with the .NET 11 toolchain pinned in
  [ADR-0001](0001-dotnet-11-and-gsharp-toolchain.md). Add `net11.0` as the
  repository's native target and retain `net8.0`, `net10.0`, and `netstandard2.0`
  for existing consumers. The three .NET targets advertise trim and NativeAOT
  compatibility. The .NET Standard target uses `Microsoft.Bcl.TimeProvider`
  and does not advertise trimming or AOT. The `net8.0` asset preserves
  compatibility; it does not extend .NET 8 runtime support. Remove it only
  after a consumer support policy defines when that can happen. Pin the AI and
  logging abstractions centrally, and pin the JSON package for `net8.0` and
  `netstandard2.0`; .NET 10 and 11 use their shared frameworks' implementations.
- Move the [Tier-2 catalog](0039-tier2-string-catalog-and-test-map.md) to the
  dependency-free `Galaxy.Base.Strings` assembly, targeting the same
  frameworks as the SDK. It remains the sole owner of indexed text.
  The assembly move is intentionally breaking before 1.0; Galaxy has not
  shipped and has no compiled consumers, so no type forwarders are provided.
  Promote `S16-012`, `S16-021`, and `S16-022` and verify their owning SDK
  tests against the compiled test map. Validation problems without catalog
  entries remain developer-facing diagnostics, not stable interface wording.
- `GalaxyClient` snapshots the [explicit options](../sdk/connections.md) and
  validates shapes and conflicts in a stable order. Nullable launch options
  preserve absence versus explicit defaults such as `FileLogging = false`.
  Preserve raw environment entries until validation finishes so null keys and
  key collisions are reported alongside other problems. Windows environment
  keys must be ASCII as an interim rule while the Unicode casing policy is
  unresolved ([intergalactive/galaxy#87](https://github.com/intergalactive/galaxy/issues/87)).
  Non-ASCII keys are reported alongside other option problems. Validation
  and launch snapshots use ASCII case-insensitive identity (SDK §4.2), and
  launch keys are uppercased (SDK §4.5), regardless of globalization mode.
  Unix keys are case-sensitive and kept as supplied, with no ASCII restriction.
  Path and address checks are lexical only; Windows UNC roots
  require both server and share, and extended drive and canonical volume GUID
  roots require a backslash at the root. Reject DPAPI keys on non-Windows
  systems and descriptor keys on Windows without checking key availability.
  Existence, permissions, DNS, process startup, and token generation are deferred. Extra
  runtime arguments are checked as strings, not parsed a second time as runtime
  flags.
- The client owns the validated connection configuration. Launchers consume
  the launch snapshot or the parsed external address; the JSON-RPC engine
  uses `RpcErrors` for wire errors. The handshake consumes the four public
  application/integration identity fields. Connection-scoped callback and
  session registries belong to the client lifecycle, not its options. The
  generated layer will sit on top of the engine using the transport seam from
  [ADR-0007](0007-generated-contracts.md). This package does not reference the
  .NET 11-only runtime, base utility, or contract assemblies. No launcher, handshake,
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
The compiler builds against all four reference sets. Gsharp.NET.Sdk
0.6.85 selects single-target language targets for its outer build, causing
MSBuild to look for .NET Framework 4.0 references there. Set the outer build's
`LanguageTargets` to the standard MSBuild cross-targeting targets instead.
Also opt out of the unused G# runtime helpers compiled for .NET 10; otherwise
they produce assembly version conflicts on .NET 8. Neither adjustment
changes the per-target compiler or suppresses warnings.

Referencing `Galaxy.Base` directly for messages would require broadening the
runtime utility assembly's target frameworks. Copying the formatter or SDK
messages would create a second catalog authority. Keeping the existing
formatter in a narrow Tier 1 assembly avoids both.

## Verification

The [SDK tests](../../test/Galaxy.Sdk.Tests/) cover validation, option
snapshots, error mapping, and the timeout table. The
[executable consumer](../../test/Fixtures/SdkTrimProbe/) roots the SDK
assembly so trim analysis is not limited to the public calls it exercises.
For example, on Linux x64:

```sh
export DOTNET_ROOT="$HOME/.dotnet" PATH="$HOME/.dotnet:$HOME/.local/bin:$PATH"
dotnet build src/Galaxy.Sdk/Galaxy.Sdk.gsproj -c Release
dotnet publish test/Fixtures/SdkTrimProbe/SdkTrimProbe.csproj -c Release \
  -r linux-x64 -p:PublishAot=true -p:TrimMode=full --artifacts-path artifacts/sdk-aot
strace -f -e trace=%file,%network,%process,write \
  artifacts/sdk-aot/publish/SdkTrimProbe/release_linux-x64/SdkTrimProbe
```

The probe initializes .NET globalization before its trace markers so the
runtime's one-time ICU loading is not counted as SDK I/O. It must exit
successfully with no filesystem, network, or process calls between its
`constructing SDK clients` and `constructed SDK clients` markers. Replace
`PublishAot=true` with `PublishTrimmed=true` and use a separate artifacts
directory to verify IL trimming without NativeAOT.
