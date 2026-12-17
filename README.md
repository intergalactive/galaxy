# galaxy

Galaxy Agent Runtime.

## Repository Layout

- `src/Galaxy.Base/` — Tier 1 base primitives, compile-time build identity (`BuildIdentity`), and controllable clock (`ManualTimeProvider`, `RuntimeClock`).
- `src/Galaxy.Contracts/` — Tier 1 embedded contract bundle, document bytes, and generated `ContractInfo` constants.
- `src/Galaxy.Runtime.Core/` — Tier 2 runtime core (references `Galaxy.Base` only).
- `src/Galaxy.Runtime/` — Tier 3 runtime assembly (core and registered leaves).
- `src/galaxy-runtime/` — Standalone `galaxy-runtime` executable.
- `src/Galaxy.Cli/` — Standalone `galaxy` CLI executable (references `Galaxy.Base` only).
- `tools/` — NativeAOT-compatible tooling (`IdentityProbe`, `Galaxy.OsCoverage`, `Galaxy.SchemaGen`, `Galaxy.SpikeCheck`).
- `ci/` — CI runner record (`ci/runners.md`) and cross-platform publish/verification scripts.
- `version.props` — Single central version source (`VersionPrefix`).
- `schema/` — Protocol version and draft 2019-09 contract schemas.
- `conformance/` — SDK scenarios, recordings, manifests, shared patterns, coverage map and test-only runner.
- `test/` — Test harness (`Galaxy.Testing.Common`), unit/integration tests (`Galaxy.Base.Tests`, `Galaxy.Bench.Tests`, `Galaxy.Conformance.Tests`, `Galaxy.SchemaGen.Tests`, `Galaxy.Tools.Tests`), and isolated build/test fixtures (`test/Fixtures/`).
- [`bench/`](bench/README.md) — Stdio benchmark harness, hot-path host, report schema, and S7 record requirements.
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
```

Building `Galaxy.Contracts` generates the bundle automatically using the build
version. See [ADR-0006](docs/adr/0006-contract-schema-bundle-and-lint.md) for
the wire naming rules, diagnostic IDs and digest inputs.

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
dotnet run --project conformance/runner -- run --sdk dotnet --driver ./path/to/driver --junit results.xml
```

See [ADR-0013](docs/adr/0013-conformance-scenario-format-and-runner.md)
for the file format, manifest rules, and how steps and observations interact.

