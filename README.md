# galaxy

Galaxy Agent Runtime.

## Repository Layout

- `src/Galaxy.Base/` — Tier 1 base primitives, compile-time build identity (`BuildIdentity`), and controllable clock (`ManualTimeProvider`, `RuntimeClock`).
- `src/Galaxy.Contracts/` — Tier 1 embedded contract bundle, DTOs, JSON contexts, admission tables, proxies, and client handlers.
- `src/Galaxy.Runtime.Core/` — Tier 2 runtime core (references `Galaxy.Base` and `Galaxy.Contracts`).
- `src/Galaxy.Runtime/` — Tier 3 runtime assembly (core and registered leaves).
- `src/galaxy-runtime/` — Standalone `galaxy-runtime` executable.
- `src/Galaxy.Cli/` — Standalone `galaxy` CLI executable (references `Galaxy.Base` only).
- `tools/` — NativeAOT-compatible tooling (`IdentityProbe`, `Galaxy.OsCoverage`, `Galaxy.SchemaGen`, `Galaxy.SpikeCheck`).
- `ci/` — CI runner record (`ci/runners.md`) and cross-platform publish/verification scripts.
- `version.props` — Single central version source (`VersionPrefix`).
- `schema/` — Protocol version and draft 2019-09 contract schemas.
- `test/` — Test harness (`Galaxy.Testing.Common`), unit/integration tests (`Galaxy.Base.Tests`, `Galaxy.SchemaGen.Tests`, `Galaxy.Tools.Tests`), and isolated build/test fixtures (`test/Fixtures/`).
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
dotnet run --project tools/Galaxy.SchemaGen -- golden --update
dotnet run --project tools/Galaxy.SchemaGen -- golden --check
dotnet run --project tools/Galaxy.SchemaGen -- generate --schema-dir test/Fixtures/GeneratedContracts/schema --out-dir artifacts/example
```

`golden --update` refreshes the committed G# under
`src/Galaxy.Contracts/Generated/`. `Galaxy.Contracts` builds the
bundle and its own isolated copy of these sources automatically. Do not edit
generated files. See [ADR-0006](docs/adr/0006-contract-schema-bundle-and-lint.md)
for schema lint and digest rules and [ADR-0007](docs/adr/0007-generated-contracts.md)
for wire types, SDK generation and the experimental diagnostic limitation.
See [ADR-0011](docs/adr/0011-schema-compat-and-golden-gates.md) for compatibility
checks and [ADR-0014](docs/adr/0014-event-envelope-persistence-and-stability.md)
for event markers, envelope validation and persistence.

The schema tests publish and run a native fixture for the host RID, so they
require the [NativeAOT prerequisites](https://learn.microsoft.com/dotnet/core/deploying/native-aot/#prerequisites).
