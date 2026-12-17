# galaxy

Galaxy Agent Runtime.

## Repository Layout

- `src/Galaxy.Base/` — Tier 1 base primitives, compile-time build identity (`BuildIdentity`), and controllable clock (`ManualTimeProvider`, `RuntimeClock`).
- `src/Galaxy.Contracts/` — Tier 1 embedded contract bundle, DTOs, JSON contexts, admission tables, proxies, and client handlers.
- `src/Galaxy.Runtime.Core/` — Tier 2 runtime core (references `Galaxy.Base` only).
- `src/Galaxy.Runtime/` — Tier 3 runtime assembly (core and registered leaves).
- `src/galaxy-runtime/` — Standalone `galaxy-runtime` executable.
- `src/Galaxy.Cli/` — Standalone `galaxy` CLI executable (references `Galaxy.Base` only).
- `tools/` — NativeAOT-compatible tooling (`IdentityProbe`, `Galaxy.OsCoverage`, `Galaxy.SchemaGen`, `Galaxy.SpikeCheck`).
- `ci/` — CI runner record (`ci/runners.md`) and cross-platform publish/verification scripts.
- `version.props` — Single central version source (`VersionPrefix`).
- `schema/` — Protocol version and draft 2019-09 contract schemas.
- `conformance/` — SDK scenarios, recordings, manifests, shared protocol and patterns, coverage map, runner, scripted wire peer (`conformance/peer/`), .NET driver shell (`conformance/drivers/dotnet/`), and isolated suite self-tests (`conformance/selftest/`).
- `test/` — Test harness (`Galaxy.Testing.Common`), unit/integration tests (`Galaxy.Base.Tests`, `Galaxy.Conformance.Tests`, `Galaxy.SchemaGen.Tests`, `Galaxy.Tools.Tests`), and isolated build/test fixtures (`test/Fixtures/`).
- `bench/` — Performance benchmarks.
- `spikes/` — Technical feasibility spikes.
- `docs/adr/` — Architecture Decision Records (see [`docs/adr/README.md`](docs/adr/README.md)).

## Building and Testing

Requires `.NET SDK 11.0.101` (pinned in `global.json`) and `Gsharp.NET.Sdk 0.6.85`:

```bash
dotnet build Galaxy.slnx
dotnet test Galaxy.slnx
```

## Contract schemas

Edit the documents in `schema/`, not the generated resources. Validate them or
inspect a standalone bundle from the repository root:

```bash
dotnet run --project tools/Galaxy.SchemaGen -- lint --schema-dir schema
dotnet run --project tools/Galaxy.SchemaGen -- bundle --schema-dir schema --runtime-version 0.1.0 --out-dir artifacts/contract
dotnet run --project tools/Galaxy.SchemaGen -- generate
dotnet run --project tools/Galaxy.SchemaGen -- generate --schema-dir test/Fixtures/GeneratedContracts/schema --out-dir artifacts/example
```

`generate` defaults to `schema/` and writes inspectable G# to the ignored
`src/Galaxy.Contracts/Generated/` directory. `Galaxy.Contracts` builds the
bundle and its own isolated copy of these sources automatically. Do not edit
generated files. See [ADR-0006](docs/adr/0006-contract-schema-bundle-and-lint.md)
for schema lint and digest rules and [ADR-0007](docs/adr/0007-generated-contracts.md)
for wire types, SDK generation and the experimental diagnostic limitation.

The schema tests publish and run a native fixture for the host RID, so they
require the [NativeAOT prerequisites](https://learn.microsoft.com/dotnet/core/deploying/native-aot/#prerequisites).

## SDK conformance

From the repository root, validate the suite and check the committed coverage
map, or explicitly regenerate it after changing scenarios:

```bash
dotnet run --project conformance/runner -- validate --root conformance
dotnet run --project conformance/runner -- validate --write-coverage
```

`--strict-coverage` makes missing required sections fatal. Without it, missing
sections are reported; schema errors and byte drift always fail validation.
Run a protocol-1 driver with:

```bash
dotnet run --project conformance/runner -- run --sdk dotnet --driver ./path/to/driver --peer ./path/to/galaxy-conformance-peer --junit results.xml
```

Run the isolated wire-tier self-test against `galaxy-conformance-peer` and the
suite-only fixture schema bundle:

```bash
dotnet run --project conformance/runner -- selftest --root conformance --driver conformance/selftest/bin/Release/net11.0/galaxy-conformance-selftest-driver --peer conformance/peer/bin/Release/net11.0/galaxy-conformance-peer --schema-bundle conformance/selftest/schema/bundle.json --junit artifacts/selftest.xml
```

The [.NET driver shell](docs/adr/0019-dotnet-conformance-driver-shell.md)
accepts `--conformance-protocol 1`. Its SDK operation table starts empty;
an unregistered operation reports `other` and fails the scenario. After a
Release build, exercise the shell with the separate wire fixture instead:

```bash
conformance/runner/bin/Release/net11.0/Galaxy.Conformance.Runner selftest \
  --driver test/Fixtures/DotnetDriver/bin/Release/net11.0/galaxy-conformance-dotnet-fixture \
  --peer conformance/peer/bin/Release/net11.0/galaxy-conformance-peer \
  --scenario conformance/selftest/scenarios/selftest-001.json \
  --junit artifacts/dotnet-wire.xml
```

See [ADR-0013](docs/adr/0013-conformance-scenario-format-and-runner.md)
for the file format, manifest rules, and how steps and observations interact,
and [ADR-0016](docs/adr/0016-scripted-peer-and-wire-tier.md) for the scripted
peer, bidirectional schema validation, incarnations, and wire-tier CI job.
