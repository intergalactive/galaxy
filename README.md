# galaxy

Galaxy Agent Runtime.

## Repository Layout

- `src/Galaxy.Base/` — Tier 1 base primitives, compile-time build identity (`BuildIdentity`), controllable clock (`ManualTimeProvider`, `RuntimeClock`), and concurrency primitives ([executors and owned tasks](docs/adr/0008-executors-owned-tasks-and-async-discipline.md), [stale-work fences and closeable gates](docs/adr/0012-concurrency-patterns-p1-to-p5.md)).
- `src/Galaxy.Base.Strings/` — Tier 1 interface string catalog and typed formatter shared by the SDK and catalog tooling.
- `src/Galaxy.Contracts/` — Tier 1 embedded contract bundle, document bytes, generated `ContractInfo` constants, DTOs, JSON contexts, admission tables, proxies, and client handlers.
- `src/Galaxy.Runtime.Core/` — Tier 2 runtime core, session event envelopes, typed seam registry, and [host-event delivery](docs/adr/0026-host-event-delivery.md) (references `Galaxy.Base` and `Galaxy.Contracts`).
- `src/Galaxy.Runtime.Replay/` — Replay request normalization and exact comparison of canonical requests ([ADR-0010](docs/adr/0010-replay-request-normalizers.md)).
- `src/Galaxy.Runtime/` — Tier 3 runtime assembly and composition root; explicitly registers hooks from Tier 3 feature leaves as they land.
- `src/galaxy-runtime/` — Standalone `galaxy-runtime` executable.
- `src/Galaxy.Cli/` — Standalone `galaxy` CLI executable (references `Galaxy.Base` only).
- `src/Galaxy.Sdk/` — Multi-targeted .NET client package with [connection options](docs/sdk/connections.md) and SDK error types.
- `tools/` — NativeAOT-compatible tooling (`IdentityProbe`, `Galaxy.OsCoverage`, `Galaxy.SchemaGen`, `Galaxy.SpikeCheck`, `Galaxy.StringCatalog`).
- [`strings/`](strings/README.md) — Tier-2 interface string index, pending IDs, and compiled test mappings.
- `ci/` — CI runner record (`ci/runners.md`) and cross-platform publish/verification scripts.

The shared provider transport primitives in `Galaxy.Base.Network` cover SSE
framing, response metadata, wire errors, request IDs, and retry timing.
See [ADR-0089](docs/adr/0089-shared-provider-transport.md).
- `version.props` — Single central version source (`VersionPrefix`).
- `schema/` — Protocol version and draft 2019-09 contract schemas.
- `conformance/` — SDK scenarios, recordings, manifests, shared patterns, coverage map, test-only runner, scripted wire peer, and isolated suite self-tests.
- `test/` — Test harness (`Galaxy.Testing.Common`), compiled metadata reader (`Galaxy.Architecture.Metadata`), test suites (`Galaxy.Architecture.Tests`, `Galaxy.Base.Tests`, `Galaxy.Bench.Tests`, `Galaxy.Conformance.Tests`, `Galaxy.SchemaGen.Tests`, `Galaxy.Sdk.Tests`, `Galaxy.StringCatalog.Tests`, `Galaxy.Tools.Tests`), and isolated build/test fixtures (`test/Fixtures/`).
- [`bench/`](bench/README.md) — Stdio benchmark harness, hot-path host, report schema, and S7 record requirements.
- `spikes/` — Technical feasibility spikes.
- `docs/adr/` — Architecture Decision Records (see [`docs/adr/README.md`](docs/adr/README.md)).
- `docs/runtime/` — Runtime [logging and diagnostics](docs/runtime/diagnostics.md).

`Galaxy.Base` also provides
[shared byte-stream framing](docs/adr/0024-content-length-and-ndjson-framing.md)
and [launch-time process containment](docs/adr/0040-launch-time-process-containment.md).
The runtime [execution target seam](docs/adr/0096-execution-target-seam.md)
routes workspace operations separately from host work.
The [shared `o200k_base` token estimator](docs/adr/0107-token-estimate-and-context-budget.md)
counts text without a provider and supports session-scoped prompt estimates.

## Standalone transport

`galaxy-runtime --data-dir <private-directory>` serves JSON-RPC on stdio by
default. Pass `--port 0` instead to listen on an OS-assigned TCP port, printed
once on stdout. TCP defaults to `127.0.0.1`; set `--host <ip-address>` with
`--port` to choose another loopback address. Plain TCP rejects non-loopback
addresses even if `GALAXY_CONNECTION_TOKEN` is configured. When set, TCP
clients must still supply that token in `connect`. Remote listeners require
WebSocket with TLS, not `--port`.
See [ADR-0097](docs/adr/0097-session-directory-and-loopback-tcp.md).

## Building and Testing

See [Contributing](CONTRIBUTING.md) for CI guidance and bug priorities.

Requires `.NET SDK 11.0.101` (pinned in `global.json`) and `Gsharp.NET.Sdk 0.6.85`:

```bash
dotnet build Galaxy.slnx
dotnet test Galaxy.slnx
```

Building the runtime on its target platform requires a C compiler (`cc` on
Unix or Visual Studio C++ Build Tools on Windows). The build compiles a
vendored subset of QuickJS-NG for the regex engine; it does not fetch native sources.
The architecture suite builds a fully trimmed NativeAOT probe, so the full
test run also needs the [NativeAOT prerequisites](https://learn.microsoft.com/dotnet/core/deploying/native-aot/#prerequisites).
For the layer rules, Core API review process, and registration contract, see
[ADR-0005](docs/adr/0005-layering-exposure-and-seam-registry.md).

The architecture suite also checks compiled product IL for async-discipline
violations and for compare instructions on `Nullable<T>` struct values,
which ECMA-335 disallows. Build the solution first: the nullable comparison
check needs the product assemblies for every shipped target framework.

## Contract schemas

See [server queries](docs/protocol/server-queries.md) for liveness, version
reporting, and retrieving the embedded contract over JSON-RPC.

Edit the documents in `schema/`, not the generated resources. Validate them or
inspect a standalone bundle from the repository root:

```bash
dotnet run --project tools/Galaxy.SchemaGen -- lint --schema-dir schema
dotnet run --project tools/Galaxy.SchemaGen -- bundle --schema-dir schema --runtime-version 0.1.0 --out-dir artifacts/contract
dotnet run --project tools/Galaxy.SchemaGen -- compat --base-git origin/main
dotnet run --project tools/Galaxy.SchemaGen -- golden --update
dotnet run --project tools/Galaxy.SchemaGen -- golden --check
dotnet run --project tools/Galaxy.SchemaGen -- generate --schema-dir test/Fixtures/GeneratedContracts/schema --out-dir artifacts/example
```

`golden --update` regenerates the committed G# goldens in
`src/Galaxy.Contracts/Generated/` and removes stale generated files.
`Galaxy.Contracts` builds the
bundle and its own isolated copy of these sources automatically. Do not edit
generated files. See [ADR-0006](docs/adr/0006-contract-schema-bundle-and-lint.md)
for schema lint and digest rules, [ADR-0007](docs/adr/0007-generated-contracts.md)
for wire types and SDK generation, and
[ADR-0011](docs/adr/0011-schema-compat-and-golden-gates.md) for the gates.
See [ADR-0014](docs/adr/0014-event-envelope-persistence-and-stability.md)
for envelope validation, event markers and persistence, and
[ADR-0027](docs/adr/0027-generated-router-and-native-handler-registry.md)
for the generated native routing table and engine startup validation.

The schema tests publish and run a native fixture for the host RID, so they
require the [NativeAOT prerequisites](https://learn.microsoft.com/dotnet/core/deploying/native-aot/#prerequisites).

## Settings file

`settings.json` accepts comments and trailing commas. Known names use
camelCase; alternate case, snake_case, and kebab-case spellings are accepted.
Unknown settings are preserved and reported. Startup uses defaults for a
malformed file, but writes are refused until the file can be parsed.

Use the optional `"$schema"` editor hint
`https://galaxy.intergalactive.dev/docs/schemas/settings/1.schema.json`, or
point your editor at the [checked-in schema](schemas/settings.schema.json).
The [settings metadata](schemas/settings.metadata.json) lists registered
leaves, not every reserved configuration name.

For schema checks, parse JSONC and keep the last value for duplicate
property names in objects the schema checks. In user settings, unchecked
subtrees are left untouched. For repository settings only, remove exact `__proto__`,
`constructor`, and `prototype` property names recursively before checking
the schema. The same names remain subject to normal validation in user settings.

```sh
dotnet run --project tools/Galaxy.SettingsGen -c Release -- --update schemas
dotnet run --project tools/Galaxy.SettingsGen -c Release -- --check schemas
```

See [ADR-0055](docs/adr/0055-settings-loading-and-schema.md) for the loading
and generation rules.

## SDK conformance

From the repository root, validate the suite and check the committed coverage
fragments, or explicitly regenerate them after changing scenarios:

```bash
dotnet run --project conformance/runner -- validate --root conformance
dotnet run --project conformance/runner -- validate --write-coverage
```

See [SDK conformance manifests](conformance/README.md) for adding entries to
new slice fragments.

`--strict-coverage` makes missing required sections fatal. Without it, missing
sections are reported; schema errors and byte drift always fail validation.
Run a protocol-1 driver with:

```bash
dotnet run --project conformance/runner -- run --sdk dotnet --driver ./path/to/driver --peer ./path/to/galaxy-conformance-peer --junit results.xml
```

The [.NET driver shell](docs/adr/0025-dotnet-conformance-driver-shell.md)
accepts `--conformance-protocol 1`. Its SDK operation table starts empty;
an unregistered operation reports `other` and fails the scenario. To exercise
its wire launch with the separate fixture, run:

```bash
dotnet test test/Galaxy.Conformance.Tests -c Release \
  --filter 'FullyQualifiedName~TrivialWireScenarioPassesWithFixtureOperations'
```

See [ADR-0013](docs/adr/0013-conformance-scenario-format-and-runner.md)
for the file format, manifest rules, and how steps and observations interact.
See [ADR-0016](docs/adr/0016-scripted-peer-and-wire-tier.md) for running the
isolated wire-tier self-test and how the scripted peer works.
