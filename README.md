# galaxy

Galaxy Agent Runtime.

## Repository Layout

- `src/Galaxy.Base/` — Tier 1 base primitives, compile-time build identity (`BuildIdentity`), controllable clock (`ManualTimeProvider`, `RuntimeClock`), and concurrency primitives (`OwnedTaskScope`, `DedicatedThreadFactory`, `DedicatedThreadNames`, P1–P10).
- `src/Galaxy.Contracts/` — Tier 1 embedded contract bundle, DTOs, JSON contexts, admission tables, proxies, and client handlers.
- `src/Galaxy.Runtime.Core/` — Tier 2 runtime core, typed seam registry, and protocol router (references `Galaxy.Base` and `Galaxy.Contracts`).
- `src/Galaxy.Runtime/` — Composition root; explicitly registers hooks from Tier 3 feature leaves as they land.
- `src/galaxy-runtime/` — Standalone `galaxy-runtime` executable.
- `src/Galaxy.Cli/` — Standalone `galaxy` CLI executable (references `Galaxy.Base` only).
- `tools/` — NativeAOT-compatible tooling (`IdentityProbe`, `Galaxy.OsCoverage`, `Galaxy.SchemaGen`, `Galaxy.SpikeCheck`).
- `ci/` — CI runner record (`ci/runners.md`) and cross-platform publish/verification scripts.
- `version.props` — Single central version source (`VersionPrefix`).
- `schema/` — Protocol version and draft 2019-09 contract schemas.
- `test/` — Test harness (`Galaxy.Testing.Common`), compiled metadata reader (`Galaxy.Architecture.Metadata`), test suites (`Galaxy.Base.Tests`, `Galaxy.Bench.Tests`, `Galaxy.SchemaGen.Tests`, `Galaxy.Tools.Tests`, `Galaxy.Architecture.Tests`), and isolated build/test fixtures (`test/Fixtures/`).
- [`bench/`](bench/README.md) — Stdio benchmark harness, hot-path host, report schema, and S7 record requirements.
- `spikes/` — Technical feasibility spikes.
- `docs/adr/` — Architecture Decision Records (see [`docs/adr/README.md`](docs/adr/README.md)).

## Building and Testing

Requires `.NET SDK 11.0.101` (pinned in `global.json`) and `Gsharp.NET.Sdk 0.6.85`:

```bash
dotnet build Galaxy.slnx
dotnet test Galaxy.slnx
```

The architecture suite builds a fully trimmed NativeAOT probe, so the full
test run also needs [native build prerequisites](https://learn.microsoft.com/dotnet/core/deploying/native-aot/#prerequisites).
For the layer rules, Core API review process, and registration contract, see
[ADR-0005](docs/adr/0005-layering-exposure-and-seam-registry.md).

## Contract schemas

Edit the documents in `schema/`, not the generated resources. Validate them or
inspect a standalone bundle from the repository root:

```bash
dotnet run --project tools/Galaxy.SchemaGen -- lint --schema-dir schema
dotnet run --project tools/Galaxy.SchemaGen -- bundle --schema-dir schema --runtime-version 0.1.0 --out-dir artifacts/contract
dotnet run --project tools/Galaxy.SchemaGen -- generate
```

Building `Galaxy.Contracts` generates the bundle and its isolated wire sources
automatically. `generate` writes an inspectable copy under the ignored
`src/Galaxy.Contracts/Generated/` directory. See
[ADR-0006](docs/adr/0006-contract-schema-bundle-and-lint.md) for lint and digests
and [ADR-0007](docs/adr/0007-generated-contracts.md) for wire and SDK generation.
See [ADR-0027](docs/adr/0027-generated-router-and-native-handler-registry.md)
for native handler registration and route validation.

