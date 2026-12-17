# galaxy

Galaxy Agent Runtime.

## Repository Layout

- `src/Galaxy.Base/` — Tier 1 base primitives, compile-time build identity (`BuildIdentity`), and controllable clock (`ManualTimeProvider`, `RuntimeClock`).
- `src/Galaxy.Runtime.Core/` — Tier 2 runtime core and typed seam registry (references `Galaxy.Base` only).
- `src/Galaxy.Runtime/` — Composition root; explicitly registers hooks from Tier 3 feature leaves as they land.
- `src/galaxy-runtime/` — Standalone `galaxy-runtime` executable.
- `src/Galaxy.Cli/` — Standalone `galaxy` CLI executable (references `Galaxy.Base` only).
- `tools/` — NativeAOT-compatible tooling (`IdentityProbe`, `Galaxy.OsCoverage`, `Galaxy.SpikeCheck`, `Galaxy.StringCatalog`).
- [`strings/`](strings/README.md) — Tier-2 interface string index, pending IDs, and compiled test mappings.
- `ci/` — CI runner record (`ci/runners.md`) and cross-platform publish/verification scripts.
- `version.props` — Single central version source (`VersionPrefix`).
- `schema/` — Contract schemas.
- `test/` — Test harness (`Galaxy.Testing.Common`), compiled metadata reader (`Galaxy.Architecture.Metadata`), test suites (`Galaxy.Base.Tests`, `Galaxy.Tools.Tests`, `Galaxy.Architecture.Tests`, `Galaxy.StringCatalog.Tests`), and isolated build/test fixtures (`test/Fixtures/`).
- `bench/` — Performance benchmarks.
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

